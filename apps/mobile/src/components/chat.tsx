import { canShowPendingResponse } from "../../../../packages/protocol/src/traceStage.ts";
import { PeerMessageRow } from "./PeerMessageRow"; import { MobileDeliverableCard } from "./MobileDeliverableCard"; import { resolveMobileDeliverableBaseUrl } from "../lib/mobileDeliverableWidget";
import { MobileChatEmptyNotice } from "./MobileChatEmptyNotice";
import { resolveMobileChatEmptyNotice, resolveMobileConnectionNote } from "../lib/mobileChatEmptyNotice";
import { sameChatViewAgentFields, resolvePlatformTextSelectable } from "../lib/mobileRenderStability";
import { createContext, memo, useCallback, useContext, useEffect, useMemo, useRef, useState, type ComponentProps, type ComponentRef } from "react";
import * as ReactNative from "react-native";
import { AccessibilityInfo, AppState, Image, Linking, Platform, Pressable, ScrollView, View, type NativeScrollEvent, type NativeSyntheticEvent, type ViewProps } from "react-native";
import { FlashList, type FlashListRef, type ListRenderItem } from "@shopify/flash-list";
import { Text as PaperText } from "react-native-paper";
const Text = ({ selectable, ...rest }: ComponentProps<typeof PaperText>) => <PaperText {...rest} selectable={resolvePlatformTextSelectable(selectable, Platform.OS)} />;
import { MaterialCommunityIcons } from "@expo/vector-icons";
import * as Clipboard from "expo-clipboard";
import * as Haptics from "expo-haptics";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  applySessionDeltaPage,
  buildMinimalSettledSummary,
  classifyMinimalTraceAction,
  extractAskQuestionAnswers,
  extractSessionDeltaAnchor,
  extractTodoListFromEvents,
  hasInlineLiveTraceTail,
  isAskQuestionResultOutput,
  isQuestionToolName,
  mobileTraceActionIconName,
  parseAskQuestionInput, parseChatDeliverableEvent,
  summarizeAskQuestionAnswer,
  resolveUserMessageCopyText,
  unwrapPastedContent,
  agentProgram,
  type Agent,
  type AgentSearchTarget,
  type ConvEvent,
  type SubSession,
  type TurnDiffSummary,
} from "@herdr-pocket/protocol";
import * as relayLinkMod from "../lib/relay";
import { call, subscribe } from "../lib/relay";
import { computeMobileEventsRetryDelayMs, shouldAutoRetryMobileColdStartEvents } from "../lib/session";
import {
  MOBILE_THUMB_DEFAULT_MAX_PX,
  MOBILE_THUMB_RPC_TIMEOUT_MS,
  getCachedMobileThumbnailUri,
  isMobileThumbnailKnownMissing,
  loadCachedMobileThumbnail,
  markMobileThumbnailMissing,
} from "../lib/mediaReadQueue";
import { classifyMobileThumbnailFailure } from "../lib/chunkedBinaryFetch";
import { planStreamRetry } from "../lib/streamRetry";
import { splitPictures } from "../lib/attach";
import { classifyMobileAttachmentLines, isPseudoMediaPath } from "../lib/videoAttachments";
import { followSends, forget, forgetAllForAgent, useCapturedCommands, useUploadProgress } from "../lib/outbox";
import { clearMobileQueueForAgent, isMobileAgentEffectivelyWorking, recordMobileSessionEvents, useMobileQueue, type MobileQueuedPrompt } from "../lib/chatQueue";
import {
  getMobileSessionReset,
  subscribeMobileSessionReset,
  triggerMobileSessionReset,
  type MobileSessionResetNotice,
} from "../lib/sessionReset";
import {
  MOBILE_PARTIAL_JSON_KEY_RE,
  combineOlderAndLiveEvents,
  extractMobileInlineEditDiff,
  filterMobileTerminalQueuedItems,
  foldEvents,
  foldMobileConvEventsIncremental,
  interleaveMobileRows,
  applyMobileSingleTailFreshLive,
  markMobileTailStreaming,
  mergeEvents,
  prependOlderEvents,
  resolveMobileOlderPageNext,
  shouldTriggerMobileLoadOlder,
  prettyMaybeJson,
  pushModelSwitch,
  reconcileMobileSessionPage,
  reconcileShellPendingSends,
  resolveUnreadAnchor,
  toolCategory,
  toolInputFilePath,
  toolSummary,
  type FoldEventsOptions,
  type MobileIncrementalFoldCache,
  type MobileParsedTodoEntry,
  type MobileTurnEntry,
  type Row,
  type ToolCall,
  type ToolResult,
} from "../lib/chatFold";
import {
  createLiveArrivalTracker,
  extractThinkingPreview,
  normalizeReasoningText,
  splitStableMarkdownPrefix,
  updateLiveArrivalTracker,
  useSmoothStreamText,
  type LiveArrivalItem,
} from "../lib/smoothStream";
import { applog } from "../lib/applog";
import { registerDefaultMobileTraceLogSink, useMobilePersistentTraceOpen } from "../lib/mobileTraceCollapseState";
import {
  createInitialMobileSessionState,
  isMobileLiveBusyAgent,
  resolveMobileNotFoundAction,
  resolveMobileQuerySessionSync,
  resolveMobileSessionTransition,
  type MobileSessionState,
} from "../lib/chatSessionState";
import {
  MOBILE_BACKFILL_EVENTS_LIMIT,
  MOBILE_CHAT_FLASHLIST_DRAW_DISTANCE,
  MOBILE_INITIAL_LOADING_REVEAL_MS,
  MOBILE_INITIAL_SSE_BUFFER_WAIT_MS,
  getCachedMobileSessionEvents,
  invalidateMobileSessionCache,
  resolveMobileInitialFetchPlan,
  scheduleAfterMobileInteractions,
  setCachedMobileSessionEvents,
  type MobileInteractionRunner,
} from "../lib/mobileSessionEventsCache";
import { useLive, usePending, useSettings, type PendingSend } from "../lib/store";
import { useKeyboardState } from "../lib/useKeyboardState";
import { parseClickableFileTarget, type ParsedFileTarget } from "../lib/fileLinks";
import { fixCjkEmphasis } from "../lib/markdown";
import {
  MOBILE_CHAT_BOTTOM_CLEARANCE_PX,
  MOBILE_SCROLL_OVERFLOW_EPSILON_PX,
  resolveMobileScrollFabVisibility,
} from "../lib/mobileUiHelpers";
import { MOBILE_CHAT_BOTTOM_OFFSET_THRESHOLD_PX } from "../lib/chatViewportAnchor";
import { CHAT_SCROLL_EVENT_THROTTLE_MS, beginChatJumpToStart, beginChatScrollDrag, beginChatScrollMomentum, beginChatScrollToBottom, canRunChatKeepReading, clearChatScrollToBottom, createChatScrollGuardState, endChatScrollDrag, endChatScrollMomentum, isChatScrollGestureActive, pinChatScrollAtBottom, recordChatScrollCorrection, shouldCaptureChatHoldOnScroll, shouldSettleChatToBottom, type MobileChatScrollGuardState } from "../lib/mobileScrollStability";
import { openSub, SUB_STATUS, type Crumb } from "../lib/subnav";
import { parseTerminalChatTranscript } from "../lib/terminalChat";
import { usePalette } from "../theme/theme";
import { useReducedMotionFlag } from "../theme/pocketMotion";
import { fonts, radius, space, statusColors, type Palette } from "../theme/tokens";
import {
  findActiveInlineTraceTailRow,
  formatTurnElapsedCompact,
  planTransientNotFoundRetry,
  resolveTurnElapsedSec,
  shouldRenderBottomThinkingIndicator,
} from "../lib/mobileMusePhysics";
import {
  classifyMobileReplyOutcome,
  createMobileRetryIdempotencyGuard,
  findRetrySourcePromptForChatRows,
  projectInvertedWithDateDividers,
  type MobileModelSwitchChoice,
} from "../lib/mobileChatRecoveryAndDate";
import {
  FOLLOW_DEADLINE_MARGIN_MS,
  FOLLOW_MAX_TIMER_DELAY_MS,
  computeNextPendingFollowDeadlineMs,
  describeMobileMessageToolState,
  extractMobileToolTodoEntries,
  friendlyToolMeta,
  getWarmMobileFoldCache,
  isMobileTodoToolName,
  setWarmMobileFoldCache,
  shortModelLabel,
  tacticalChipLook,
  toParsedFileTarget,
} from "../lib/mobileChatToolHelpers";
import { MobileDateDivider, MobileFailedReplyCard, MobileSwitchModelRetrySheet } from "./MobileChatRecoveryElements";
import { CalmWaitingBubble } from "./MobileMuseElements";
import { PocketFeatheredText, PocketMobileComposerShell, PocketQuietProgressLine, solveComposerFloatingRectAvoidance } from "./PocketMobileComposerShell";
import { EmptyState, PocketToast } from "./ui";
import { PocketButton, PocketSpinner } from "./pocket";
import { MobileLightboxModal, type MobileLightboxItem } from "./MobileLightboxModal";
import { MobileTextSelectModal } from "./MobileTextSelectModal";
import { Md, MdImageContext } from "./md";
import { MarkdownWebContext } from "./MarkdownWebLinks";
import { resolveMobileRemoteLink } from "../lib/mobileRemoteLinkRouter";
import { useMobileRemoteLinks } from "../lib/useMobileRemoteLinks.ts";
import { MobileSearchContext, useMobileChatSearch, useMobileSearchText } from "./MobileChatSearch";
import { DocumentImage } from "./DocumentImage";
import { imageReadKey, thumbnailProse } from "../lib/documentMedia";
import { SendMark } from "./outbox";
import { MobileCommandCard as MobileCommandCardView } from "./MobileCommandCard";
import { MobilePendingFileChips } from "./MobileComposerAttachments";
import { MOBILE_CHAT_LIST_CONTENT_STYLE_KB as CHAT_LIST_CONTENT_STYLE, shouldPinInvertedChatOnHeightShrink } from "../lib/mobileAttachmentPreview";
import {
  MobileSentFileChips,
  MobileSentImageGrid,
  MobileSentMediaCards,
  resolveMobilePhotoGridLayout,
} from "./MobileChatAttachmentBubbles";
import { CuteIcon } from "./icons";
import { ModelBrandIcon } from "./ModelBrandIcon";
import { computeMobileTurnDiffByAnchorRow, MobileTurnDiffBadge } from "./MobileTurnDiffBadge";

function getMobileInteractionRunner(): MobileInteractionRunner | undefined {
  return (ReactNative as { InteractionManager?: { runAfterInteractions?: MobileInteractionRunner } }).InteractionManager
    ?.runAfterInteractions;
}

export {
  MOBILE_PARTIAL_JSON_KEY_RE,
  foldEvents,
  mergeEvents,
  prettyMaybeJson,
  pushModelSwitch,
  resolveMobileScrollFabVisibility,
  toolSummary,
  type Row,
};

const clock = (ts: number) => {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};

// ---------------------------------------------------------------------------
// Rows (pure tool/todo/scheduler helpers live in `../lib/mobileChatToolHelpers`)
// ---------------------------------------------------------------------------

const mdCache = new WeakMap<Palette, Map<number, ReturnType<typeof makeMdStyles>>>();

/** Markdown styles for a look; the same object for the same palette and scale, so every bubble shares one renderer (see `Md`). */
export function mdStyles(p: Palette, scale: number) {
  let byScale = mdCache.get(p);
  if (!byScale) mdCache.set(p, (byScale = new Map()));
  let s = byScale.get(scale);
  if (!s) byScale.set(scale, (s = makeMdStyles(p, scale)));
  return s;
}

function makeMdStyles(p: Palette, scale: number) {
  const base = 16 * scale;
  return {
    body: { color: p.ink, fontFamily: fonts.body, fontSize: base, lineHeight: 24 * scale },
    strong: { fontFamily: fonts.bodyBold, fontWeight: "700" as const },
    em: { fontStyle: "italic" as const },
    heading1: { fontFamily: fonts.bodyBold, fontSize: base * 1.32, lineHeight: base * 1.72, color: p.ink },
    heading2: { fontFamily: fonts.bodyBold, fontSize: base * 1.18, lineHeight: base * 1.58, color: p.ink },
    heading3: { fontFamily: fonts.bodyBold, fontSize: base * 1.08, lineHeight: base * 1.48, color: p.ink },
    link: { color: p.accentText },
    bullet_list_icon: { color: p.accentText, marginTop: 1 },
    ordered_list_icon: { color: p.accentText },
    code_inline: {
      fontFamily: fonts.mono,
      fontSize: base * 0.85,
      backgroundColor: p.lineSoft,
      color: p.ink,
      borderWidth: 0,
      borderColor: "transparent",
      borderRadius: 5,
      padding: 0,
      paddingHorizontal: 4,
      paddingVertical: 1,
    },
    fence: {
      fontFamily: fonts.mono,
      fontSize: 12.5 * scale,
      lineHeight: 12.5 * scale * 1.55,
      backgroundColor: p.surface,
      color: p.ink,
      borderRadius: radius.sm,
      borderWidth: 1,
      borderColor: p.divider,
      padding: space.md,
    },
    code_block: { fontFamily: fonts.mono, fontSize: 12.5 * scale, backgroundColor: p.surface2, borderRadius: radius.sm, padding: space.md, borderWidth: 0 },
    blockquote: { backgroundColor: p.surface2, borderLeftColor: p.accentText, borderLeftWidth: 3, paddingHorizontal: space.md, borderRadius: radius.xs },
    hr: { backgroundColor: p.divider },
    table: { borderColor: p.divider, backgroundColor: p.surface, borderRadius: radius.sm },
    thead: { backgroundColor: p.surface2 }, tbody: { backgroundColor: p.surface }, tr: { borderBottomColor: p.divider },
    th: { paddingHorizontal: 10, paddingVertical: 8, borderRightColor: p.lineSoft, color: p.ink, fontFamily: fonts.bodyBold, fontWeight: "700" as const },
    td: { paddingHorizontal: 10, paddingVertical: 7, borderRightColor: p.lineSoft, color: p.ink },
  };
}

const thinkingMdCache = new WeakMap<Palette, Map<number, ReturnType<typeof makeThinkingMdStyles>>>();

/** Compact Markdown styles for expanded thinking bodies (cached per palette & scale). */
function thinkingMdStyles(p: Palette, scale: number) {
  let byScale = thinkingMdCache.get(p);
  if (!byScale) thinkingMdCache.set(p, (byScale = new Map()));
  let s = byScale.get(scale);
  if (!s) byScale.set(scale, (s = makeThinkingMdStyles(p, scale)));
  return s;
}

function makeThinkingMdStyles(p: Palette, scale: number) {
  const base = 12.5 * scale;
  return {
    body: { color: p.muted, fontFamily: fonts.body, fontSize: base, lineHeight: 21 },
    paragraph: { marginTop: 0, marginBottom: 4 },
    strong: { fontFamily: fonts.bodySemi, fontWeight: "600" as const, color: p.ink },
    em: { fontStyle: "italic" as const },
    heading1: { fontFamily: fonts.bodySemi, fontSize: base, lineHeight: 21, color: p.ink, marginTop: 4, marginBottom: 2 },
    heading2: { fontFamily: fonts.bodySemi, fontSize: base, lineHeight: 21, color: p.ink, marginTop: 4, marginBottom: 2 },
    heading3: { fontFamily: fonts.bodySemi, fontSize: base, lineHeight: 21, color: p.ink, marginTop: 4, marginBottom: 2 },
    link: { color: p.accentText },
    bullet_list_icon: { color: p.faint, marginTop: 1 },
    ordered_list_icon: { color: p.faint },
    code_inline: {
      fontFamily: fonts.mono,
      fontSize: base * 0.9,
      backgroundColor: p.lineSoft,
      color: p.ink,
      borderWidth: 0,
      borderColor: "transparent",
      borderRadius: 4,
      padding: 0,
      paddingHorizontal: 4,
    },
    fence: {
      fontFamily: fonts.mono,
      fontSize: 11.5 * scale,
      lineHeight: 11.5 * scale * 1.5,
      backgroundColor: p.surface2,
      color: p.ink,
      borderRadius: radius.sm,
      borderWidth: 1,
      borderColor: p.divider,
      padding: space.sm,
    },
    code_block: { fontFamily: fonts.mono, fontSize: 11.5 * scale, backgroundColor: p.surface2, borderRadius: radius.sm, padding: space.sm, borderWidth: 0 },
    blockquote: { backgroundColor: "transparent", borderLeftColor: p.divider, borderLeftWidth: 2, paddingHorizontal: space.sm, borderRadius: 0 },
    hr: { backgroundColor: p.divider },
  };
}

/** Small tappable translucent porcelain chip that expands into a monospace, height-capped, scrollable block. */
const FoldChip = memo(function FoldChip({ resetKey, label, icon, body, align = "center", a11y }: { resetKey?: string; label: string; icon: "information-outline" | "paperclip" | "image-outline"; body: string; align?: "center" | "flex-end"; a11y: string }) {
  const p = usePalette();
  const chip = tacticalChipLook(p, icon === "information-outline" ? "sky" : "neutral");
  const [open, setOpen] = useState(false);
  useEffect(() => { setOpen(false); }, [resetKey]);
  return (
    <View style={{ alignItems: open ? "stretch" : align, gap: space.xs }}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        accessibilityLabel={`${a11y}，${open ? "点按收起" : "点按展开"}`}
        onPress={() => setOpen((v) => !v)}
        hitSlop={6}
        style={({ pressed }) => ({ alignSelf: open ? (align === "center" ? "center" : "flex-end") : undefined, flexDirection: "row", alignItems: "center", gap: 5, maxWidth: "100%", minHeight: 28, paddingHorizontal: 9, borderRadius: 8, backgroundColor: pressed ? chip.pressedBg : chip.bg, borderWidth: 1, borderColor: chip.border, transform: [{ scale: pressed ? 0.97 : 1 }] })}
      >
        <View style={{ width: 5.5, height: 5.5, borderRadius: 3, backgroundColor: chip.dot }} />
        <MaterialCommunityIcons name={icon} size={12.5} color={p.muted} />
        <Text numberOfLines={1} style={{ flexShrink: 1, color: p.ink, fontSize: 12, fontFamily: fonts.bodySemi }}>{label}</Text>
        <MaterialCommunityIcons name={open ? "chevron-up" : "chevron-down"} size={13} color={p.faint} />
      </Pressable>
      {open ? (
        <View style={{ backgroundColor: chip.bg, borderRadius: 8, borderWidth: 1, borderColor: chip.border, maxHeight: 280, overflow: "hidden" }}>
          <ScrollView nestedScrollEnabled contentContainerStyle={{ padding: space.md }}>
            <Text selectable style={{ fontFamily: fonts.mono, fontSize: 11.5, lineHeight: 17, color: p.muted }}>{body}</Text>
          </ScrollView>
        </View>
      ) : null}
    </View>
  );
});

const IO_PREVIEW_LIMIT = 4000;
const STEP_WINDOW = 50;
const USER_LONG_CHARS = 700;
const USER_LONG_LINES = 10;
const EMPTY_MOBILE_QUEUE: MobileQueuedPrompt[] = [];

const IMAGE_PATH_IN_TEXT_RE =
  /(?:^|[\s(`"'<])((?:\/|~\/|[A-Za-z]:[\\/])[^\s`"'<>()[\]]+\.(?:png|jpe?g|webp|gif|bmp|avif))(?=$|[\s)`"',.;:!?])/gi;
const MIN_INLINE_IMAGE_TEXT_LEN = 6;
const MAX_INLINE_IMAGE_THUMBS = 4;

function extractImagePathsFromText(text: string): string[] {
  if (!text || text.length < MIN_INLINE_IMAGE_TEXT_LEN) return [];
  if (!/\.(?:png|jpe?g|webp|gif|bmp|avif)/i.test(text)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  const prose = thumbnailProse(text);
  IMAGE_PATH_IN_TEXT_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = IMAGE_PATH_IN_TEXT_RE.exec(prose)) !== null) {
    const p = m[1]?.trim();
    // Reject shell globs (*?{}<>), template vars, ellipsis, ranges (01..08.jpg), Android device paths, and /v1/ or /api/ routes.
    if (!p || /^https?:/i.test(p) || isPseudoMediaPath(p) || seen.has(p)) continue;
    seen.add(p);
    out.push(p);
    if (out.length >= MAX_INLINE_IMAGE_THUMBS) break;
  }
  return out;
}

/** Lazy inline remote image thumbnail loaded over `files.read` RPC with bounded cache & scheduler (PC parity). */
const MobileInlineImageThumb = memo(function MobileInlineImageThumb({
  path,
  size = 76,
  width,
  height,
  galleryPaths,
}: {
  path: string;
  size?: number;
  width?: number;
  height?: number;
  galleryPaths?: readonly string[];
}) {
  const tileW = width ?? size;
  const tileH = height ?? size;
  const p = usePalette();
  const subs = useContext(SubCtx);
  const deviceId = subs?.deviceId;
  const agentKey = subs?.agentKey;
  const [uri, setUri] = useState<string | null>(() =>
    deviceId ? getCachedMobileThumbnailUri(deviceId, path, MOBILE_THUMB_DEFAULT_MAX_PX) : null,
  );
  const [gone, setGone] = useState<boolean>(() =>
    deviceId ? isMobileThumbnailKnownMissing(deviceId, path, MOBILE_THUMB_DEFAULT_MAX_PX) : false,
  );
  const [transientErr, setTransientErr] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);

  useEffect(() => {
    if (!deviceId) {
      setUri(null);
      setGone(false);
      setTransientErr(false);
      return;
    }
    const cached = getCachedMobileThumbnailUri(deviceId, path, MOBILE_THUMB_DEFAULT_MAX_PX);
    if (cached) {
      setUri(cached);
      setGone(false);
      setTransientErr(false);
      return;
    }
    if (isMobileThumbnailKnownMissing(deviceId, path, MOBILE_THUMB_DEFAULT_MAX_PX)) {
      setUri(null);
      setGone(true);
      setTransientErr(false);
      return;
    }
    if (!agentKey) return;
    setUri(null);
    setGone(false);
    setTransientErr(false);
    let cancelled = false;
    const req = loadCachedMobileThumbnail({
      deviceId,
      path,
      maxPx: MOBILE_THUMB_DEFAULT_MAX_PX,
      fetcher: () =>
        call(
          deviceId,
          "files.read",
          {
            agent: agentKey,
            path,
            thumbnail: true,
            thumbMaxPx: MOBILE_THUMB_DEFAULT_MAX_PX,
          },
          MOBILE_THUMB_RPC_TIMEOUT_MS,
        ),
    });
    void req.promise
      .then((dataUri) => {
        if (cancelled) return;
        if (dataUri) {
          setUri(dataUri);
          return;
        }
        // Empty payload without explicit not_found/forbidden: keep clickable retry instead of hiding forever.
        setTransientErr(true);
      })
      .catch((err) => {
        if (cancelled) return;
        if (classifyMobileThumbnailFailure(err) === "permanent") {
          markMobileThumbnailMissing(deviceId, path, MOBILE_THUMB_DEFAULT_MAX_PX);
          setGone(true);
        } else {
          setTransientErr(true);
        }
      });
    return () => {
      cancelled = true;
      req.cancel();
    };
  }, [agentKey, deviceId, path, retryNonce]);

  if (gone) return null;
  const name = path.split(/[\\/]/).filter(Boolean).pop() || path;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={transientErr ? `重试加载图片 ${name}` : `查看图片 ${name}`}
      onPress={() => {
        if (transientErr && !uri) {
          setRetryNonce((n) => n + 1);
          return;
        }
        const siblingImages =
          galleryPaths && galleryPaths.length > 1 ? galleryPaths.map((gp) => toParsedFileTarget(gp)) : undefined;
        subs?.onOpenFile?.(toParsedFileTarget(path), siblingImages ? { siblingImages } : undefined);
      }}
      style={({ pressed }) => ({
        width: tileW,
        height: tileH,
        borderRadius: radius.md,
        overflow: "hidden",
        borderWidth: 1,
        borderColor: p.divider,
        backgroundColor: p.surface2,
        opacity: pressed ? 0.82 : 1,
        alignItems: "center",
        justifyContent: "center",
        paddingHorizontal: uri ? 0 : 6,
      })}
    >
      {uri ? (
        <Image source={{ uri }} style={{ width: tileW, height: tileH }} resizeMode="cover" />
      ) : transientErr ? (
        <View style={{ alignItems: "center", justifyContent: "center", gap: 3 }}>
          <MaterialCommunityIcons name="image-broken-variant" size={20} color={p.muted} />
          <Text numberOfLines={1} style={{ fontSize: 10.5, color: p.accentText, fontFamily: fonts.bodySemi }}>
            点按重试
          </Text>
        </View>
      ) : (
        <View style={{ alignItems: "center", justifyContent: "center", gap: 3 }}>
          <MaterialCommunityIcons name="image-outline" size={20} color={p.faint} />
          {tileW >= 96 ? (
            <Text numberOfLines={1} style={{ fontSize: 10.5, color: p.faint }}>
              加载中…
            </Text>
          ) : null}
        </View>
      )}
    </Pressable>
  );
});

/** Compact 1-line collapsible TodoWrite tactical porcelain task chip (default collapsed; expands smoothly on tap). */
const MobileTodoChecklistCard = memo(function MobileTodoChecklistCard({ items, resetKey }: { items: MobileParsedTodoEntry[]; resetKey?: string }) {
  const p = usePalette();
  const [expanded, setExpanded] = useState(false);
  useEffect(() => { setExpanded(false); }, [resetKey]);
  if (!items.length) return null;
  const doneCount = items.filter((i) => i.done).length;
  const allDone = doneCount === items.length;
  const chip = tacticalChipLook(p, allDone ? "jade" : "sky");
  const progressPct = Math.round((doneCount / items.length) * 100);
  const activeEntry = items.find((i) => i.active) ?? items.find((i) => !i.done) ?? null;
  const summaryText = allDone ? "全部已完成" : (activeEntry?.text ?? "");
  const visibleItems = items.slice(0, 12);
  return (
    <View style={{ alignSelf: "stretch", marginTop: 4, marginBottom: 4, borderRadius: 8, borderWidth: 1, borderColor: chip.border, backgroundColor: chip.bg, overflow: "hidden" }}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        accessibilityLabel={`任务清单，已完成 ${doneCount}/${items.length}，${expanded ? "点按收起" : "点按展开"}`}
        onPress={() => setExpanded((v) => !v)}
        style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 6, minHeight: 28, paddingHorizontal: 9, paddingVertical: 5, backgroundColor: pressed ? chip.pressedBg : "transparent", transform: [{ scale: pressed ? 0.97 : 1 }] })}
      >
        <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: chip.dot, flexShrink: 0 }} />
        <MaterialCommunityIcons name={allDone ? "check" : "format-list-checks"} size={13} color={p.muted} />
        <Text style={{ fontFamily: fonts.monoBold, fontSize: 11.5, color: p.ink, flexShrink: 0 }}>任务 {doneCount}/{items.length}</Text>
        {summaryText ? (
          <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, fontFamily: fonts.bodySemi, fontSize: 12, color: allDone ? chip.dot : p.muted }}>{summaryText}</Text>
        ) : <View style={{ flex: 1 }} />}
        <MaterialCommunityIcons name={expanded ? "chevron-down" : "chevron-right"} size={14} color={p.faint} />
      </Pressable>

      {expanded ? (
        <View style={{ paddingHorizontal: 8, paddingBottom: 7, paddingTop: 2, gap: 4 }}>
          <View style={{ height: 3, borderRadius: 999, backgroundColor: p.divider, overflow: "hidden", marginHorizontal: 4 }}>
            <View style={{ height: "100%", width: `${progressPct}%`, borderRadius: 999, backgroundColor: chip.dot, opacity: 0.78 }} />
          </View>
          <View style={{ gap: 2 }}>
            {visibleItems.map((item, idx) => (
              <View key={`${idx}-${item.text.slice(0, 20)}`} style={{ flexDirection: "row", alignItems: "flex-start", gap: 8, paddingHorizontal: 8, paddingVertical: 5, borderRadius: 8, borderLeftWidth: item.active ? 2.5 : 0, borderLeftColor: item.active ? chip.dot : "transparent", backgroundColor: item.active ? p.surface : "transparent" }}>
                <View style={{ width: 14, height: 17, alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
                  {item.done ? (
                    <MaterialCommunityIcons name="check" size={13} color={chip.dot} />
                  ) : item.active ? (
                    <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: chip.dot }} />
                  ) : (
                    <View style={{ width: 5, height: 5, borderRadius: 2.5, backgroundColor: p.faint, opacity: 0.45 }} />
                  )}
                </View>
                <Text style={{ flex: 1, minWidth: 0, fontSize: 12, lineHeight: 17, color: item.active ? p.ink : item.done ? p.faint : p.muted, fontFamily: item.active ? fonts.bodySemi : fonts.body }}>{item.text}</Text>
              </View>
            ))}
          </View>
        </View>
      ) : null}
    </View>
  );
});

/** Isolated 1s elapsed timer for live streaming thinking rows (0 parent re-renders). */
const StreamingElapsed = memo(function StreamingElapsed({ active }: { active: boolean }) {
  const p = usePalette();
  const startedAtRef = useRef<number>(Date.now());
  const [sec, setSec] = useState(0);
  useEffect(() => {
    if (!active) return;
    startedAtRef.current = Date.now();
    setSec(0);
    const id = setInterval(() => {
      setSec(Math.max(1, Math.floor((Date.now() - startedAtRef.current) / 1000)));
    }, 1000);
    return () => clearInterval(id);
  }, [active]);
  if (!active || sec < 1) return null;
  const label = sec >= 60 ? `${Math.floor(sec / 60)}m ${sec % 60}s` : `${sec}s`;
  return <Text style={{ fontFamily: fonts.mono, fontSize: 11, color: p.faint }}>{label}</Text>;
});

/** Isolated leaf reading ephemeral uploadProgress without triggering persisted `usePending` writes. */
const PendingSendMark = memo(function PendingSendMark({ send, agentKey }: { send: PendingSend; agentKey: string }) {
  const liveProgress = useUploadProgress((s) => (send.state === "sending" ? s.byId[send.id] : undefined));
  const merged = useMemo(
    () => (liveProgress && !send.uploadProgress ? { ...send, uploadProgress: liveProgress } : send),
    [liveProgress, send],
  );
  return <SendMark send={merged} agentKey={agentKey} time={clock(send.ts)} />;
});

/** `send`: sent from this phone and not in the conversation yet; its state shows under the bubble. */
const UserBubble = memo(function UserBubble({
  rowId, text, injected, ts, send, agentKey, pictures, attachments, badge,
}: {
  rowId?: string; text: string; injected?: string; ts?: number; send?: PendingSend; agentKey?: string; pictures?: string[]; attachments?: readonly string[]; badge?: string;
}) {
  const p = usePalette();
  const scale = useSettings((s) => s.textScale);
  const subs = useContext(SubCtx);
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const recycleId = rowId ?? send?.id;
  useEffect(() => {
    setExpanded(false); setCopied(false); setCopyFailed(false);
    if (copyTimerRef.current) { clearTimeout(copyTimerRef.current); copyTimerRef.current = null; }
  }, [recycleId]);
  useEffect(() => () => {
    if (copyTimerRef.current) { clearTimeout(copyTimerRef.current); copyTimerRef.current = null; }
  }, []);

  // Picture/video paths sent with a message (and Claude Code's [Image #n] marks) fold cleanly.
  const shown = useMemo(() => splitPictures(text), [text]);
  const classified = useMemo(() => classifyMobileAttachmentLines(shown.lines), [shown.lines]);
  const nonVideoLines = useMemo(() => [...classified.images, ...classified.others], [classified.images, classified.others]);
  const textLines = useMemo(() => (shown.text ? shown.text.split("\n") : []), [shown.text]);
  const isLong = shown.text.length > USER_LONG_CHARS || textLines.length > USER_LONG_LINES;
  const searchText = useMobileSearchText(rowId, shown.text, p.accentText, 10);
  useEffect(() => { if (searchText && isLong) setExpanded(true); }, [isLong, searchText]);
  const displayText = useMemo(() => {
    if (!isLong || expanded) return shown.text;
    const clippedByLines = textLines.length > USER_LONG_LINES ? textLines.slice(0, USER_LONG_LINES).join("\n") : shown.text;
    return clippedByLines.length > USER_LONG_CHARS ? `${clippedByLines.slice(0, USER_LONG_CHARS)}…` : `${clippedByLines}…`;
  }, [expanded, isLong, shown.text, textLines]);

  const copyText = useMemo(() => resolveUserMessageCopyText(text, attachments), [attachments, text]);
  const handleCopy = useCallback(async () => {
    const payload = typeof copyText === "string" ? copyText : (shown.text || text);
    if (!payload) return;
    if (copyTimerRef.current) { clearTimeout(copyTimerRef.current); copyTimerRef.current = null; }
    let ok = false;
    try { ok = (await Clipboard.setStringAsync(payload)) !== false; } catch { ok = false; }
    if (ok) Haptics.selectionAsync().catch(() => {});
    setCopied(ok);
    if (typeof setCopyFailed === "function") setCopyFailed(!ok);
    copyTimerRef.current = setTimeout(() => { setCopied(false); if (typeof setCopyFailed === "function") setCopyFailed(false); copyTimerRef.current = null; }, ok ? 1500 : 2400);
  }, [typeof copyText === "string" ? copyText : "", shown.text, text]);

  const remoteImagePaths = useMemo(() => {
    if (pictures?.length || !classified.images.length) return [];
    return classified.images.filter((l) => /^(?:\/|~\/|[A-Za-z]:[\\/])/.test(l.trim())).slice(0, 9);
  }, [classified.images, pictures?.length]);
  const hasRenderedImages = Boolean(pictures?.length || (remoteImagePaths.length > 0 && subs?.deviceId && subs?.agentKey));
  const renderedFileLines = useMemo(
    () => (hasRenderedImages ? classified.others : nonVideoLines),
    [classified.others, hasRenderedImages, nonVideoLines],
  );
  const remoteGridLayout = useMemo(
    () => resolveMobilePhotoGridLayout(remoteImagePaths.length),
    [remoteImagePaths.length],
  );

  return (
    <View style={{ alignItems: "flex-end", gap: space.xs }}>
      {shown.text ? (
        <View style={{ maxWidth: "78%", backgroundColor: p.bubble, borderRadius: 20, borderBottomRightRadius: 6, paddingHorizontal: 14, paddingVertical: 10, gap: isLong ? 6 : 0 }}>
          <Text selectable onTextLayout={expanded || !isLong ? searchText?.onLayout : undefined} style={{ color: p.ink, fontSize: 16 * scale, lineHeight: 24 * scale }}>
            {(expanded || !isLong) && searchText ? searchText.content : displayText}
          </Text>
          {isLong ? (
            <Pressable
              accessibilityRole="button"
              onPress={() => setExpanded((v) => !v)}
              hitSlop={6}
              style={{ alignSelf: "flex-end", flexDirection: "row", alignItems: "center", gap: 3 }}
            >
              <Text style={{ color: p.accentText, fontFamily: fonts.bodyBold, fontSize: 12 }}>
                {expanded ? "收起" : `展开全部（${shown.text.length} 字）`}
              </Text>
              <MaterialCommunityIcons name={expanded ? "chevron-up" : "chevron-down"} size={14} color={p.accentText} />
            </Pressable>
          ) : null}
        </View>
      ) : null}
      <MobileSentMediaCards
        videos={classified.videos}
        audios={classified.audios}
        audioIcon="music-note-outline"
        audioActionLabel="点按播放音频"
        onOpenPath={subs?.onOpenFile ? (mp) => subs.onOpenFile?.(toParsedFileTarget(mp)) : undefined}
      />
      {pictures?.length ? (
        <MobileSentImageGrid
          pictures={pictures}
          onOpenIndex={(i) =>
            subs?.onOpenLightbox?.(
              pictures.map((u, idx) => ({ id: `sent-pic-${idx}`, name: `图片 ${idx + 1}`, uri: u })),
              i,
            )
          }
        />
      ) : remoteImagePaths.length > 0 && subs?.deviceId && subs?.agentKey ? (
        <View
          style={{
            flexDirection: "row",
            flexWrap: "wrap",
            justifyContent: "flex-end",
            gap: 6,
            maxWidth: remoteGridLayout.maxGridWidth,
          }}
        >
          {remoteImagePaths.map((imgPath) => (
            <MobileInlineImageThumb
              key={imgPath}
              path={imgPath}
              width={remoteGridLayout.tileWidth}
              height={remoteGridLayout.tileHeight}
              galleryPaths={remoteImagePaths}
            />
          ))}
        </View>
      ) : null}
      {renderedFileLines.length > 0 ? (
        <MobileSentFileChips
          lines={renderedFileLines}
          onOpenPath={subs?.onOpenFile ? (fp) => subs.onOpenFile?.(toParsedFileTarget(fp)) : undefined}
        />
      ) : !hasRenderedImages && shown.count > 0 && classified.videos.length === 0 && classified.audios.length === 0 ? (
        <FoldChip
          label={`附件 ×${shown.count}`}
          icon="paperclip"
          body={shown.lines.join("\n")}
          align="flex-end"
          a11y={`这条消息带了 ${shown.count} 个附件`}
        />
      ) : null}
      {send?.attachments?.length ? <MobilePendingFileChips attachments={send.attachments} /> : null}
      {injected ? <FoldChip label="附加内容" icon="paperclip" body={injected} align="flex-end" a11y="这条消息的附加内容" /> : null}
      {send && agentKey ? (
        <PendingSendMark send={send} agentKey={agentKey} />
      ) : badge ? (
        <Text style={{ color: p.accentText, fontSize: 11 }}>{badge}</Text>
      ) : ts ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
          {rowId && subs?.onRewindToMessage ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="回退到此消息"
              hitSlop={6}
              onPress={() => {
                Haptics.selectionAsync().catch(() => {});
                subs.onRewindToMessage?.(rowId);
              }}
              style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 3, opacity: pressed ? 0.55 : 0.85 })}
            >
              <MaterialCommunityIcons name="history" size={12} color={p.faint} />
              <Text style={{ color: p.faint, fontSize: 11 }}>回退</Text>
            </Pressable>
          ) : null}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="复制消息"
            hitSlop={6}
            onPress={handleCopy}
            style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 3, opacity: pressed ? 0.55 : 0.85 })}
          >
            <MaterialCommunityIcons name={copied ? "check" : "content-copy"} size={11.5} color={copied ? p.accentText : copyFailed ? p.error : p.faint} />
            <Text style={{ color: copied ? p.accentText : copyFailed ? p.error : p.faint, fontSize: 11 }}>{copied ? "已复制" : copyFailed ? "复制失败" : "复制"}</Text>
          </Pressable>
          <Text style={{ color: p.faint, fontSize: 11, fontFamily: fonts.mono }}>{clock(ts)}</Text>
        </View>
      ) : null}
    </View>
  );
});

/** Children of the session on screen, keyed by the parent tool_call that spawned them, plus card actions. */
registerDefaultMobileTraceLogSink((ev) => {
  applog("info", "ui.trace.state", "trace.toggle", { ...ev });
});

const SubCtx = createContext<{
  byCall: Map<string, SubSession>;
  open: (s: SubSession) => void;
  agentKey?: string;
  deviceId?: string;
  traceScopeKey?: string;
  onSwitchToTerminal?: () => void;
  onOpenFile?: (target: ParsedFileTarget, meta?: { siblingImages?: ParsedFileTarget[] }) => void;
  onOpenLightbox?: (items: MobileLightboxItem[], index: number) => void;
  onLinkPress?: (url: string) => boolean;
  onRewindToMessage?: (eventId: string) => void;
  retryingRowId?: string | null; turnDiffs?: ReadonlyMap<string, TurnDiffSummary>;
  onRetryAssistantRow?: (rowId: string) => void;
  onSwitchModelAssistantRow?: (rowId: string) => void;
} | null>(null);

function useMobileStreamInstant(): boolean {
  const [instant, setInstant] = useState(false);
  useEffect(() => {
    let alive = true;
    let reduced = false;
    let backgrounded = AppState.currentState !== "active";
    const sync = () => {
      if (alive) setInstant(reduced || backgrounded);
    };
    void AccessibilityInfo.isReduceMotionEnabled?.()
      .then((v) => {
        reduced = Boolean(v);
        sync();
      })
      .catch(() => {});
    const reduceSub = AccessibilityInfo.addEventListener?.("reduceMotionChanged", (v) => {
      reduced = Boolean(v);
      sync();
    });
    const appSub = AppState.addEventListener?.("change", (nextState) => {
      backgrounded = nextState !== "active";
      sync();
    });
    return () => {
      alive = false;
      reduceSub?.remove?.();
      appSub?.remove?.();
    };
  }, []);
  return instant;
}

/** Coalescing window (ms) for Fabric Markdown AST updates while streaming to prevent 60-120Hz remount freezes. */
const STREAM_TAIL_COMMIT_INTERVAL_MS = 64;

/** Isolated leaf for streaming assistant replies with memoized stable Markdown prefix and throttled tail commits. */
const StreamingMobileAssistantBody = memo(function StreamingMobileAssistantBody({
  text,
  streaming,
  explicitPartial,
  animateFromStart = false,
  streamKey,
  styles,
  onLinkPress,
}: {
  text: string;
  streaming: boolean;
  explicitPartial: boolean;
  animateFromStart?: boolean;
  streamKey?: string;
  styles: ReturnType<typeof mdStyles>;
  onLinkPress?: (url: string) => boolean;
}) {
  const instant = useMobileStreamInstant();
  const { displayedText, isAnimating } = useSmoothStreamText(text, streaming, {
    instant,
    animateFromStart,
    allowDrainAfterStop: animateFromStart,
    targetLagMs: animateFromStart ? 200 : undefined,
    commitIntervalMs: STREAM_TAIL_COMMIT_INTERVAL_MS,
    streamKey,
  });
  const splitCacheRef = useRef<{ key?: string; text: string; splitIndex: number; stable: string; tail: string }>({
    key: streamKey,
    text: "",
    splitIndex: 0,
    stable: "",
    tail: "",
  });

  const split = useMemo(() => {
    const prev = splitCacheRef.current;
    if (prev.key === streamKey && prev.text === displayedText) return prev;
    let next: { splitIndex: number; stable: string; tail: string };
    if (
      prev.key === streamKey &&
      prev.splitIndex > 0 &&
      displayedText.length > prev.splitIndex &&
      displayedText.charCodeAt(prev.splitIndex) === 10 &&
      displayedText.startsWith(prev.stable)
    ) {
      const sub = splitStableMarkdownPrefix(displayedText, prev.splitIndex + 1);
      if (sub.splitIndex > prev.splitIndex) {
        next = sub;
      } else {
        next = {
          splitIndex: prev.splitIndex,
          stable: prev.stable,
          tail: displayedText.slice(prev.splitIndex + 1),
        };
      }
    } else {
      next = splitStableMarkdownPrefix(displayedText, 0);
    }
    const cached = { key: streamKey, text: displayedText, ...next };
    splitCacheRef.current = cached;
    return cached;
  }, [displayedText, streamKey]);

  const stableMd = useMemo(() => (split.stable ? fixCjkEmphasis(split.stable) : ""), [split.stable]);
  const tailMd = useMemo(() => fixCjkEmphasis(split.tail), [split.tail]);
  const showCaret = explicitPartial || (streaming && isAnimating);
  const plainFeatheredTail = Boolean(showCaret && tailMd && !/[`*#[\]|>]/.test(tailMd));

  return (
    <View
      accessibilityLiveRegion={showCaret ? "polite" : "none"}
      style={{ alignSelf: "stretch", paddingHorizontal: 2, paddingVertical: space.xxs }}
    >
      {stableMd ? <Md style={styles} onLinkPress={onLinkPress}>{stableMd}</Md> : null}
      {plainFeatheredTail ? (
        <PocketFeatheredText text={tailMd} streaming color={styles.body.color} fontSize={styles.body.fontSize} lineHeight={styles.body.lineHeight} />
      ) : (
        <Md style={styles} onLinkPress={onLinkPress} streaming={showCaret || streaming}>{tailMd}</Md>
      )}
    </View>
  );
});

/** The agent's reply, always in full on the canvas surface with a footer, copy action, model and image previews. */
const AssistantBlock = memo(function AssistantBlock({
  rowId,
  text,
  ts,
  model,
  streaming,
  liveTail,
  freshLive,
  streamKey,
}: {
  rowId?: string;
  text: string;
  ts?: number;
  model?: string;
  streaming?: boolean;
  liveTail?: boolean;
  freshLive?: boolean;
  streamKey?: string;
}) {
  const p = usePalette();
  const scale = useSettings((s) => s.textScale);
  const styles = mdStyles(p, scale);
  const subs = useContext(SubCtx);
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const [selectOpen, setSelectOpen] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    setCopied(false); setCopyFailed(false); setSelectOpen(false);
    if (copyTimerRef.current) { clearTimeout(copyTimerRef.current); copyTimerRef.current = null; }
  }, [streamKey]);
  useEffect(() => () => {
    if (copyTimerRef.current) { clearTimeout(copyTimerRef.current); copyTimerRef.current = null; }
  }, []);
  const explicitPartial = Boolean(streaming);
  const activeStreaming = explicitPartial || Boolean(liveTail);
  const useLiveStream = Boolean(freshLive) || activeStreaming;
  const searchText = useMobileSearchText(rowId, text, p.accentText, 0);
  const replyOutcome = useMemo(
    () => classifyMobileReplyOutcome({ role: "assistant", text, streaming: activeStreaming }),
    [activeStreaming, text],
  );
  const md = useMemo(() => (useLiveStream || replyOutcome.kind !== "ok" ? "" : fixCjkEmphasis(text)), [replyOutcome.kind, text, useLiveStream]);
  const modelShort = useMemo(() => shortModelLabel(model), [model]);
  const inlineImages = useMemo(
    () => (!activeStreaming && replyOutcome.kind === "ok" && subs?.deviceId && subs?.agentKey ? extractImagePathsFromText(text) : []),
    [activeStreaming, replyOutcome.kind, subs?.agentKey, subs?.deviceId, text],
  );
  const handleCopy = useCallback(async () => {
    if (!text) return;
    if (copyTimerRef.current) { clearTimeout(copyTimerRef.current); copyTimerRef.current = null; }
    let ok = false;
    try { ok = (await Clipboard.setStringAsync(text)) !== false; } catch { ok = false; }
    if (ok) Haptics.selectionAsync().catch(() => {});
    setCopied(ok);
    if (typeof setCopyFailed === "function") setCopyFailed(!ok);
    copyTimerRef.current = setTimeout(() => { setCopied(false); if (typeof setCopyFailed === "function") setCopyFailed(false); copyTimerRef.current = null; }, ok ? 1500 : 2400);
  }, [text]);

  if (replyOutcome.kind !== "ok") {
    return (
      <MobileFailedReplyCard
        outcome={replyOutcome}
        palette={p}
        scale={scale}
        timeLabel={ts ? clock(ts) : null}
        retrying={Boolean(rowId && subs?.retryingRowId === rowId)}
        canRetry={Boolean(rowId && subs?.onRetryAssistantRow)}
        canSwitchModel={Boolean(rowId && subs?.onSwitchModelAssistantRow)}
        copied={copied}
        onRetry={rowId && subs?.onRetryAssistantRow ? () => subs.onRetryAssistantRow?.(rowId) : undefined}
        onSwitchModelRetry={rowId && subs?.onSwitchModelAssistantRow ? () => subs.onSwitchModelAssistantRow?.(rowId) : undefined}
        onCopy={handleCopy}
        testIDPrefix={`mobile-chat-failed-${rowId ?? "reply"}`}
      />
    );
  }

  return (
    <View style={{ alignItems: "flex-start", gap: 5 }}>
      {searchText ? <Text selectable style={styles.body} onTextLayout={searchText.onLayout}>{searchText.content}</Text> : useLiveStream ? (
        <StreamingMobileAssistantBody
          text={text}
          streaming={activeStreaming}
          explicitPartial={explicitPartial}
          animateFromStart={Boolean(freshLive)}
          streamKey={streamKey}
          styles={styles}
          onLinkPress={subs?.onLinkPress}
        />
      ) : (
        <View
          style={{
            alignSelf: "stretch",
            paddingHorizontal: 2,
            paddingVertical: space.xxs,
          }}
        >
          <Md style={styles} onLinkPress={subs?.onLinkPress}>{md}</Md>
        </View>
      )}
      {inlineImages.length > 0 ? (() => {
        const grid = resolveMobilePhotoGridLayout(inlineImages.length);
        return (
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, paddingLeft: 2, maxWidth: grid.maxGridWidth }}>
            {inlineImages.map((imgPath) => (
              <MobileInlineImageThumb
                key={imgPath}
                path={imgPath}
                width={grid.tileWidth}
                height={grid.tileHeight}
                galleryPaths={inlineImages}
              />
            ))}
          </View>
        );
      })() : null}
      {!activeStreaming && (ts || modelShort || text.trim().length > 0) ? (
        <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 10, paddingLeft: 2, paddingTop: 1 }}>
          {ts ? <Text style={{ color: p.faint, fontSize: 11, fontFamily: fonts.mono }}>{clock(ts)}</Text> : null}
          {modelShort ? (
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 4,
                paddingHorizontal: 7,
                paddingVertical: 1.5,
                borderRadius: radius.pill,
                backgroundColor: p.surface2,
                borderWidth: 1,
                borderColor: p.divider,
              }}
            >
              <ModelBrandIcon model={model} size={11} color={p.faint} />
              <Text numberOfLines={1} style={{ color: p.muted, fontSize: 10.5, fontFamily: fonts.mono, maxWidth: 150 }}>
                {modelShort}
              </Text>
            </View>
          ) : null}
          {text.trim().length > 0 ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="选择文本"
              hitSlop={6}
              onPress={() => setSelectOpen(true)}
              style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 3, opacity: pressed ? 0.55 : 0.85 })}
            >
              <MaterialCommunityIcons name="cursor-text" size={11.5} color={p.faint} />
              <Text style={{ color: p.faint, fontSize: 11 }}>选择</Text>
            </Pressable>
          ) : null}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="复制回复内容"
            hitSlop={6}
            onPress={handleCopy}
            style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 3, opacity: pressed ? 0.55 : 0.85 })}
          >
            <MaterialCommunityIcons name={copied ? "check" : "content-copy"} size={11.5} color={copied ? p.accentText : copyFailed ? p.error : p.faint} />
            <Text style={{ color: copied ? p.accentText : copyFailed ? p.error : p.faint, fontSize: 11 }}>{copied ? "已复制" : copyFailed ? "复制失败" : "复制"}</Text>
          </Pressable>
          {rowId && subs?.turnDiffs?.get(rowId) ? <MobileTurnDiffBadge summary={subs.turnDiffs.get(rowId)!} /> : null}
        </View>
      ) : null}
      {selectOpen ? (
        <MobileTextSelectModal visible text={text} onClose={() => setSelectOpen(false)} />
      ) : null}
    </View>
  );
});

/** Isolated uncapped-Hz leaf for expanded live thinking text on Mobile (borderless compact Markdown, zero jump). */
const StreamingMobileThinkingBody = memo(function StreamingMobileThinkingBody({
  text,
  streaming,
  animateFromStart = false,
  streamKey,
}: {
  text: string;
  streaming: boolean;
  animateFromStart?: boolean;
  streamKey?: string;
}) {
  const p = usePalette();
  const scale = useSettings((s) => s.textScale);
  const subs = useContext(SubCtx);
  const thinkingStyles = thinkingMdStyles(p, scale);
  const instant = useMobileStreamInstant();
  const { displayedText, isAnimating } = useSmoothStreamText(text, streaming, {
    instant,
    animateFromStart,
    allowDrainAfterStop: animateFromStart,
    targetLagMs: animateFromStart ? 200 : undefined,
    commitIntervalMs: STREAM_TAIL_COMMIT_INTERVAL_MS,
    streamKey,
  });
  const normalizedText = useMemo(() => normalizeReasoningText(displayedText), [displayedText]);
  const splitCacheRef = useRef<{ key?: string; text: string; splitIndex: number; stable: string; tail: string }>({
    key: streamKey,
    text: "",
    splitIndex: 0,
    stable: "",
    tail: "",
  });
  const showCaret = streaming || isAnimating;
  const split = useMemo(() => {
    if (!showCaret) return null;
    const prev = splitCacheRef.current;
    if (prev.key === streamKey && prev.text === normalizedText) return prev;
    let next: { splitIndex: number; stable: string; tail: string };
    if (
      prev.key === streamKey &&
      prev.splitIndex > 0 &&
      normalizedText.length > prev.splitIndex &&
      normalizedText.charCodeAt(prev.splitIndex) === 10 &&
      normalizedText.startsWith(prev.stable)
    ) {
      const sub = splitStableMarkdownPrefix(normalizedText, prev.splitIndex + 1);
      if (sub.splitIndex > prev.splitIndex) {
        next = sub;
      } else {
        next = {
          splitIndex: prev.splitIndex,
          stable: prev.stable,
          tail: normalizedText.slice(prev.splitIndex + 1),
        };
      }
    } else {
      next = splitStableMarkdownPrefix(normalizedText, 0);
    }
    const cached = { key: streamKey, text: normalizedText, ...next };
    splitCacheRef.current = cached;
    return cached;
  }, [normalizedText, showCaret, streamKey]);

  return (
    <View
      style={{
        marginLeft: 14,
        paddingLeft: 12,
        paddingVertical: 4,
        paddingRight: 8,
        marginTop: 2,
        marginBottom: 6,
        borderLeftWidth: 1.5,
        borderLeftColor: showCaret ? p.faint : p.divider,
      }}
    >
      {split ? (
        <>
          {split.stable ? <Md style={thinkingStyles} onLinkPress={subs?.onLinkPress}>{split.stable}</Md> : null}
          <Md style={thinkingStyles} onLinkPress={subs?.onLinkPress} streaming={showCaret}>{split.tail}</Md>
        </>
      ) : (
        <Md style={thinkingStyles} onLinkPress={subs?.onLinkPress}>{normalizedText}</Md>
      )}
    </View>
  );
});

const ThinkingPill = memo(function ThinkingPill({
  blockId,
  text,
  defaultOpen,
  streaming,
  freshLive,
  streamKey,
  inline = false,
}: {
  blockId?: string;
  text: string;
  defaultOpen?: boolean;
  streaming?: boolean;
  freshLive?: boolean;
  streamKey?: string;
  inline?: boolean;
}) {
  const p = usePalette();
  const subs = useContext(SubCtx);
  const isStreaming = Boolean(streaming);
  const stableId = blockId ?? streamKey;
  const inlineFallback = useMemo(
    () => (inline && stableId ? { blockKind: "thinking" as const, blockIds: [stableId] } : undefined),
    [inline, stableId],
  );
  const toggleCtrl = useMobilePersistentTraceOpen({
    scopeKey: subs?.traceScopeKey ?? subs?.agentKey,
    blockKind: inline ? "inline_thinking" : "thinking",
    blockId: stableId,
    fallbackLookup: inlineFallback,
    surface: "mobile_agent_chat",
    mode: "thinking",
    autoOpenTarget: Boolean(defaultOpen),
  });
  const open = toggleCtrl.open;
  const userToggledRef = useRef(toggleCtrl.userToggled);
  userToggledRef.current = toggleCtrl.userToggled;
  const initialOpenRef = useRef(open);
  const prevStreamKeyRef = useRef(stableId);
  if (prevStreamKeyRef.current !== stableId) {
    prevStreamKeyRef.current = stableId;
    initialOpenRef.current = open;
  }
  const handleToggle = useCallback(() => { toggleCtrl.toggle("user_click"); }, [toggleCtrl]);
  const preview = useMemo(() => extractThinkingPreview(text, isStreaming), [isStreaming, text]);
  const detailAnimateFromStart = Boolean(freshLive) && (isStreaming || initialOpenRef.current);
  return (
    <View style={{ alignSelf: "stretch", paddingRight: 14 }}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        accessibilityLabel={open ? "收起思考过程" : isStreaming ? "展开实时思考过程" : "展开思考过程"}
        onPress={handleToggle}
        style={({ pressed }) => ({
          flexDirection: "row",
          alignItems: "center",
          gap: 7,
          minHeight: 30,
          paddingHorizontal: 5,
          paddingVertical: 3,
          borderRadius: 9,
          backgroundColor: pressed ? p.surface3 : "transparent",
        })}
      >
        <View
          style={{
            width: 20,
            height: 20,
            alignItems: "center",
            justifyContent: "center",
            flexShrink: 0,
          }}
        >
          <MaterialCommunityIcons name="brain" size={13} color={p.faint} />
        </View>
        <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12.5, color: isStreaming ? p.ink : p.muted, flexShrink: 0 }}>
          {isStreaming ? "思考中…" : "思考过程"}
        </Text>
        {isStreaming ? <StreamingElapsed active={isStreaming} /> : null}
        {!open && preview ? (
          <Text numberOfLines={1} style={{ flex: 1, fontSize: 12, color: isStreaming ? p.muted : p.faint }}>
            {preview}
          </Text>
        ) : (
          <View style={{ flex: 1 }} />
        )}
        <MaterialCommunityIcons name={open ? "chevron-down" : "chevron-right"} size={14} color={p.faint} />
      </Pressable>
      {open ? (
        <StreamingMobileThinkingBody
          text={text}
          streaming={isStreaming}
          animateFromStart={detailAnimateFromStart}
          streamKey={streamKey ? `${streamKey}:thinking` : undefined}
        />
      ) : null}
    </View>
  );
});

function ToolSection({ resetKey, title, body, error }: { resetKey?: string; title: string; body: string; error?: boolean }) {
  const p = usePalette();
  const [full, setFull] = useState(false);
  useEffect(() => { setFull(false); }, [resetKey]);
  const clipped = !full && body.length > IO_PREVIEW_LIMIT;
  const shown = clipped
    ? `${body.slice(0, IO_PREVIEW_LIMIT)}\n…（已截断，共 ${body.length.toLocaleString()} 字符）`
    : body;
  return (
    <View style={{ gap: 4 }}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <Text style={{ color: error ? p.error : p.faint, fontSize: 11.5, fontFamily: fonts.bodyBold }}>{title}</Text>
        {clipped || full ? (
          <Pressable hitSlop={6} onPress={() => setFull((v) => !v)}>
            <Text style={{ color: p.accentText, fontSize: 11, fontFamily: fonts.bodyBold }}>
              {full ? "收起长输出" : "显示完整输出"}
            </Text>
          </Pressable>
        ) : null}
      </View>
      <View style={{ backgroundColor: error ? "transparent" : p.surface2, borderRadius: radius.sm, maxHeight: 320, overflow: "hidden" }}>
        <ScrollView nestedScrollEnabled contentContainerStyle={{ padding: space.sm }}>
          <ScrollView horizontal nestedScrollEnabled showsHorizontalScrollIndicator={false}>
            <Text selectable style={{ fontFamily: fonts.mono, fontSize: 11.5, lineHeight: 17, color: error ? p.error : p.muted }}>
              {shown}
            </Text>
          </ScrollView>
        </ScrollView>
      </View>
    </View>
  );
}

const ToolCard = memo(function ToolCard({ call: c, result, orphaned, bare }: { call: ToolCall; result?: ToolResult; orphaned?: boolean; bare?: boolean }) {
  const p = usePalette();
  const [open, setOpen] = useState(false);
  const [showOtherOptions, setShowOtherOptions] = useState(false);
  const selectedEvent = useContext(MobileSearchContext)?.eventId;
  const searchedTool = Boolean(selectedEvent && (selectedEvent === c.id || selectedEvent === result?.id));
  useEffect(() => {
    setOpen(searchedTool);
    setShowOtherOptions(false);
  }, [c.id, searchedTool]);
  const msgToolState = useMemo(() => describeMobileMessageToolState(c, result, orphaned), [c, result, orphaned]);
  const failed = Boolean(result?.is_error || msgToolState?.isError);
  const pending = !result && !orphaned;
  const meta = friendlyToolMeta(c.name, p, c.input);
  const category = toolCategory(c.name);
  const questionItems = useMemo(
    () => (isQuestionToolName(c.name) ? parseAskQuestionInput(c.input).questions : []),
    [c.input, c.name],
  );
  const questionAnswers = useMemo(
    () => (questionItems.length > 0 && result ? extractAskQuestionAnswers(result.output, questionItems) : []),
    [questionItems, result],
  );
  const questionAnswerSummary = useMemo(
    () => (questionItems.length > 0 && result ? summarizeAskQuestionAnswer(result.output, questionItems, 64) : ""),
    [questionItems, result],
  );
  const diffLines = useMemo(() => extractMobileInlineEditDiff(c), [c]);
  const todoItems = useMemo(() => {
    if (bare || !isMobileTodoToolName(c.name)) return [];
    const direct = extractMobileToolTodoEntries(c.name, c.input);
    if (direct.length > 0) return direct;
    const projected = extractTodoListFromEvents(result ? [c, result] : [c], "");
    if (!projected || projected.items.length === 0) return [];
    return projected.items
      .filter((item) => item.status !== "cancelled")
      .map((item) => ({
        text: item.content,
        done: item.status === "completed",
        active: item.status === "in_progress",
      }));
  }, [bare, c, result]);
  const summary = questionAnswerSummary
    ? `已选：${questionAnswerSummary}`
    : msgToolState
      ? msgToolState.preview
      : toolSummary(c.input);
  const input = useMemo(() => (open ? prettyMaybeJson(c.input) : ""), [open, c.input]);
  const output = useMemo(() => (open ? prettyMaybeJson(result?.output ?? "") : ""), [open, result?.output]);
  const state = msgToolState ? msgToolState.statusLabel : failed ? "失败" : pending ? "进行中" : orphaned ? "已结束" : "完成";
  const subs = useContext(SubCtx);
  const fileTarget = useMemo(() => {
    if (!subs?.onOpenFile || (category !== "read" && category !== "edit")) return null;
    return toolInputFilePath(c.input);
  }, [c.input, category, subs?.onOpenFile]);
  const child = subs?.byCall.get(c.call_id);
  const guideColor = p.divider;
  return (
    <View
      style={{
        alignSelf: "stretch",
        paddingRight: bare ? 0 : 14,
        backgroundColor: failed ? p.errorContainer : "transparent",
        borderRadius: 9,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: open }}
          accessibilityLabel={`工具 ${meta.label}，${state}，${open ? "点按收起" : "点按查看输入和输出"}`}
          onPress={() => setOpen((v) => !v)}
          style={({ pressed }) => ({
            flex: 1,
            minWidth: 0,
            flexDirection: "row",
            alignItems: "center",
            gap: 7,
            paddingHorizontal: 4,
            paddingVertical: 3,
            minHeight: 30,
            borderRadius: 9,
            backgroundColor: pressed ? p.surface2 : "transparent",
          })}
        >
          <View
            style={{
              width: 20,
              height: 20,
              borderRadius: 6,
              backgroundColor: failed ? p.errorContainer : pending ? p.accentContainer : "transparent",
              alignItems: "center",
              justifyContent: "center",
              flexShrink: 0,
            }}
          >
            <MaterialCommunityIcons name={meta.icon} size={14} color={failed ? p.error : pending ? p.accentText : p.muted} />
          </View>
          <Text style={{ fontFamily: fonts.bodySemi, color: failed ? p.error : pending ? p.ink : p.muted, fontSize: 12.5, flexShrink: 0 }}>
            {meta.label}
          </Text>
          <Text numberOfLines={1} style={{ flex: 1, fontFamily: msgToolState ? fonts.body : fonts.mono, fontSize: 11.5, color: p.faint }}>
            {summary}
          </Text>
          {msgToolState ? (
            <Text style={{ fontFamily: fonts.bodySemi, fontSize: 11, color: failed ? p.error : pending ? p.accentText : p.muted, flexShrink: 0 }}>
              {msgToolState.statusLabel}
            </Text>
          ) : null}
          {pending ? (
            <PocketSpinner size={12} />
          ) : failed ? (
            <MaterialCommunityIcons name="alert-circle" size={14} color={p.error} />
          ) : orphaned ? (
            <MaterialCommunityIcons name="minus-circle-outline" size={14} color={p.faint} />
          ) : null}
          <MaterialCommunityIcons name={open ? "chevron-down" : "chevron-right"} size={14} color={p.faint} />
        </Pressable>
        {fileTarget && subs?.onOpenFile ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`打开文件 ${fileTarget}`}
            hitSlop={6}
            onPress={() => subs.onOpenFile?.(toParsedFileTarget(fileTarget))}
            style={({ pressed }) => ({
              paddingHorizontal: 8,
              paddingVertical: 3,
              borderRadius: radius.pill,
              backgroundColor: pressed ? p.surface3 : p.surface2,
              borderWidth: 1,
              borderColor: p.divider,
              flexShrink: 0,
            })}
          >
            <Text style={{ fontSize: 11, fontFamily: fonts.bodySemi, color: p.accentText }}>打开文件</Text>
          </Pressable>
        ) : null}
      </View>
      {todoItems.length > 0 ? <MobileTodoChecklistCard resetKey={c.id} items={todoItems} /> : null}
      {questionAnswers.length > 0 ? (
        <View style={{ marginLeft: 28, marginTop: 2, marginBottom: 4, gap: 4 }}>
          {questionAnswers.map((ans, ai) => {
            const matchedQ = questionItems[ai];
            const unselectedOpts =
              matchedQ?.options.filter((_, oi) => !ans.matchedOptionIndices.includes(oi)) ?? [];
            return (
              <View key={ai} style={{ gap: 4 }}>
                <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
                  <View
                    style={{
                      paddingHorizontal: 7,
                      paddingVertical: 2,
                      borderRadius: radius.pill,
                      backgroundColor: ans.cancelled ? p.surface3 : p.accentContainer,
                    }}
                  >
                    <Text style={{ fontFamily: fonts.bodyBold, fontSize: 10.5, color: ans.cancelled ? p.muted : p.accentText }}>
                      {ans.cancelled ? "已取消" : ans.isCustom ? "已回复" : "已选"}
                    </Text>
                  </View>
                  {ans.answers.map((val, vi) => (
                    <View
                      key={vi}
                      style={{
                        paddingHorizontal: 9,
                        paddingVertical: 2,
                        borderRadius: radius.pill,
                        borderWidth: 1,
                        borderColor: p.divider,
                        backgroundColor: p.surface,
                      }}
                    >
                      <Text numberOfLines={2} style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: p.ink }}>
                        {val}
                      </Text>
                    </View>
                  ))}
                  {unselectedOpts.length > 0 ? (
                    <Pressable hitSlop={6} onPress={() => setShowOtherOptions((v) => !v)}>
                      <Text style={{ fontSize: 11, fontFamily: fonts.bodySemi, color: p.faint }}>
                        {showOtherOptions ? "收起其他选项" : `其余 ${unselectedOpts.length} 项`}
                      </Text>
                    </Pressable>
                  ) : null}
                </View>
                {showOtherOptions && unselectedOpts.length > 0 ? (
                  <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 5, opacity: 0.72 }}>
                    {unselectedOpts.map((opt, oi) => (
                      <View
                        key={oi}
                        style={{
                          paddingHorizontal: 8,
                          paddingVertical: 2,
                          borderRadius: radius.pill,
                          backgroundColor: p.surface2,
                          borderWidth: 1,
                          borderColor: p.divider,
                        }}
                      >
                        <Text style={{ fontSize: 11.5, color: p.muted }}>{opt.title}</Text>
                      </View>
                    ))}
                  </View>
                ) : null}
              </View>
            );
          })}
        </View>
      ) : null}
      {diffLines.length > 0 ? (
        <View
          style={{
            marginLeft: 26,
            marginTop: 3,
            marginBottom: 4,
            borderRadius: radius.sm,
            borderWidth: 1,
            borderColor: p.divider,
            overflow: "hidden",
            backgroundColor: p.surface2,
          }}
        >
          <ScrollView horizontal nestedScrollEnabled showsHorizontalScrollIndicator={false}>
            <View style={{ paddingVertical: 4, minWidth: "100%" }}>
              {diffLines.map((dl, idx) => {
                const isDel = dl.kind === "del";
                return (
                  <View
                    key={idx}
                    style={{
                      flexDirection: "row",
                      paddingHorizontal: 8,
                      paddingVertical: 1,
                      backgroundColor: isDel
                        ? p.dark ? "rgba(244, 63, 94, 0.16)" : "rgba(225, 29, 72, 0.09)"
                        : p.dark ? "rgba(16, 185, 129, 0.16)" : "rgba(16, 185, 129, 0.10)",
                    }}
                  >
                    <Text
                      style={{
                        width: 14,
                        fontFamily: fonts.monoBold,
                        fontSize: 11.5,
                        lineHeight: 17,
                        color: isDel ? (p.dark ? "#FDA4AF" : "#BE123C") : p.dark ? "#6EE7B7" : "#047857",
                      }}
                    >
                      {isDel ? "-" : "+"}
                    </Text>
                    <Text
                      selectable
                      style={{
                        fontFamily: fonts.mono,
                        fontSize: 11.5,
                        lineHeight: 17,
                        color: isDel ? (p.dark ? "#FECDD3" : "#9F1239") : p.dark ? "#A7F3D0" : "#065F46",
                      }}
                    >
                      {dl.text}
                    </Text>
                  </View>
                );
              })}
            </View>
          </ScrollView>
        </View>
      ) : null}
      {child && subs ? <SubLink s={child} onPress={() => subs.open(child)} /> : null}
      {open ? (
        <View style={{ marginLeft: 14, paddingLeft: 11, marginTop: 3, marginBottom: 4, borderLeftWidth: 2, borderLeftColor: guideColor, gap: space.sm }}>
          {input ? <ToolSection resetKey={`${c.id}:in`} title="输入" body={input} /> : null}
          {result ? (
            <ToolSection resetKey={`${c.id}:out`} title={failed ? "输出（出错）" : "输出"} body={output || "（没有输出）"} error={failed} />
          ) : orphaned ? (
            <Text style={{ color: p.faint, fontSize: 12 }}>这一轮已结束，未收到该工具的返回结果</Text>
          ) : (
            <Text style={{ color: p.faint, fontSize: 12 }}>还在运行，结果出来后会显示在这里</Text>
          )}
        </View>
      ) : null}
    </View>
  );
});

/** A run of tool calls on one compact borderless step line using the same grouping as desktop. */
const ToolGroup = memo(function ToolGroup({
  groupId,
  items: tools,
  thoughts,
  notes,
  entries,
  latestThought,
  streamingThinking,
  defaultOpen,
  hasFollowingAssistant,
  categorySummary,
}: {
  groupId?: string;
  items: Extract<Row, { type: "tool" }>[];
  thoughts?: string[];
  notes?: Array<{ summary: string; text: string }>;
  entries?: MobileTurnEntry[];
  latestThought?: string;
  streamingThinking?: boolean;
  defaultOpen?: boolean;
  hasFollowingAssistant?: boolean;
  categorySummary?: string;
}) {
  const p = usePalette();
  const subs = useContext(SubCtx);
  const [showAllSteps, setShowAllSteps] = useState(false);
  const prevGroupIdRef = useRef(groupId);
  const searched = useContext(MobileSearchContext)?.rowId === groupId && Boolean(groupId);
  const autoOpenTarget = searched || Boolean(defaultOpen && !hasFollowingAssistant);
  const promotedThinkingLookup = useMemo(() => {
    const ids = groupId?.startsWith("g-") ? [groupId.slice(2)] : [];
    for (const en of entries ?? []) if (en.kind === "thinking" && !ids.includes(en.id)) ids.push(en.id);
    return ids.length > 0 ? { blockKind: "thinking" as const, blockIds: ids } : undefined;
  }, [entries, groupId]);
  const toggleCtrl = useMobilePersistentTraceOpen({
    scopeKey: subs?.traceScopeKey ?? subs?.agentKey,
    blockKind: "activity_group",
    blockId: groupId,
    fallbackLookup: promotedThinkingLookup,
    surface: "mobile_agent_chat",
    mode: "grouped",
    autoOpenTarget,
  });
  useEffect(() => {
    if (prevGroupIdRef.current !== groupId) {
      prevGroupIdRef.current = groupId;
      setShowAllSteps(false);
    }
  }, [groupId]);
  const open = toggleCtrl.open;
  const userToggledRef = useRef(toggleCtrl.userToggled);
  userToggledRef.current = toggleCtrl.userToggled;
  const failed = tools.filter((t) => Boolean(t.result?.is_error || describeMobileMessageToolState(t.call, t.result, t.orphaned)?.isError)).length;
  const running = tools.filter((t) => !t.result && !t.orphaned);
  const isThinkingLive = Boolean(streamingThinking && running.length === 0);
  const activeGroup = running.length > 0 || isThinkingLive;
  const names = useMemo(() => {
    if (categorySummary) return categorySummary;
    const counts = new Map<string, number>();
    for (const t of tools) {
      const lbl = friendlyToolMeta(t.call.name, p, t.call.input).label;
      counts.set(lbl, (counts.get(lbl) ?? 0) + 1);
    }
    return [...counts].map(([n, c]) => (c > 1 ? `${n} ×${c}` : n)).join(" · ");
  }, [categorySummary, p, tools]);
  const latestTodoItems = useMemo(() => {
    const todoTools = tools.filter((t) => isMobileTodoToolName(t.call.name));
    if (todoTools.length === 0) return [];
    const groupEvents: ConvEvent[] = [];
    for (const t of todoTools) {
      groupEvents.push(t.call);
      if (t.result) groupEvents.push(t.result);
    }
    const projected = extractTodoListFromEvents(groupEvents, "");
    if (projected && projected.items.length > 0) {
      return projected.items
        .filter((item) => item.status !== "cancelled")
        .map((item) => ({
          text: item.content,
          done: item.status === "completed",
          active: item.status === "in_progress",
        }));
    }
    for (let i = todoTools.length - 1; i >= 0; i -= 1) {
      const t = todoTools[i]!;
      const parsed = extractMobileToolTodoEntries(t.call.name, t.call.input);
      if (parsed.length > 0) return parsed;
    }
    return [];
  }, [tools]);
  const current = running[running.length - 1];
  const children = tools.map((t) => subs?.byCall.get(t.call.call_id)).filter((s): s is SubSession => !!s);
  const rawThoughtText = latestThought || (thoughts?.length ? thoughts[thoughts.length - 1] : undefined);
  const thoughtText = rawThoughtText ? extractThinkingPreview(rawThoughtText, isThinkingLive) : undefined;
  const guideColor = p.divider;
  const currentMsgTool = current ? describeMobileMessageToolState(current.call, current.result, current.orphaned) : null;
  const currentMeta = current ? friendlyToolMeta(current.call.name, p, current.call.input) : null;
  const currentSummary = current ? (currentMsgTool ? currentMsgTool.preview : toolSummary(current.call.input)) : "";
  const totalEntryCount = entries?.length ?? tools.length;
  const hiddenEntryCount = !searched && !showAllSteps && totalEntryCount > STEP_WINDOW ? totalEntryCount - STEP_WINDOW : 0;
  const visibleEntries = entries ? (hiddenEntryCount > 0 ? entries.slice(-STEP_WINDOW) : entries) : undefined;
  const visibleTools = hiddenEntryCount > 0 ? tools.slice(-STEP_WINDOW) : tools;
  const lastToolKind = tools.length > 0 ? classifyMinimalTraceAction(tools[tools.length - 1]!.call.name) : "thinking";
  const settledSummary = tools.length > 0
    ? buildMinimalSettledSummary(tools.map((t) => classifyMinimalTraceAction(t.call.name)), { thoughtCount: thoughts?.length ?? 0, failedCount: failed })
    : `思考与分析（${thoughts?.length ?? 0}）`;
  return (
    <View style={{ alignSelf: "stretch", paddingRight: 14 }}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        accessibilityLabel={`${tools.length ? settledSummary : `思考与记录（${entries?.length ?? thoughts?.length ?? 0}）`}${activeGroup ? "，还在运行" : ""}，${open ? "点按收起" : "点按展开"}`}
        onPress={() => { userToggledRef.current = true; toggleCtrl.toggle("user_click"); }}
        style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 7, paddingHorizontal: 6, paddingVertical: 3, minHeight: 28, borderRadius: 8, backgroundColor: pressed ? p.surface2 : "transparent", transform: [{ scale: pressed ? 0.97 : 1 }] })}
      >
        <View style={{ width: 22, height: 22, borderRadius: 7, borderWidth: 1, borderColor: p.dark ? "#2A3040" : "#DCE1EA", backgroundColor: p.dark ? "rgba(26, 30, 40, 0.90)" : "rgba(247, 248, 250, 0.94)", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
          {activeGroup ? <PocketSpinner size={12} color={p.dark ? "#38BDF8" : "#0284C7"} /> : <MaterialCommunityIcons name={mobileTraceActionIconName(lastToolKind) as never} size={13} color={failed ? (p.dark ? "#F87171" : "#DC2626") : p.muted} />}
        </View>
        <Text numberOfLines={1} style={{ fontFamily: fonts.bodySemi, color: failed ? p.error : isThinkingLive ? p.accentText : p.ink, fontSize: 12.5, flex: !activeGroup ? 1 : undefined, flexShrink: activeGroup ? 0 : 1 }}>
          {running.length ? `执行中 · ${tools.length} 步` : isThinkingLive ? (tools.length ? `思考中… · ${tools.length} 步` : "思考中…") : settledSummary}
        </Text>
        {activeGroup ? <Text numberOfLines={1} style={{ flex: 1, fontSize: 12, color: p.faint }}>{names}</Text> : null}
        {failed && activeGroup ? <Text style={{ color: p.error, fontFamily: fonts.bodyBold, fontSize: 11.5 }}>{failed} 失败</Text> : null}
        <MaterialCommunityIcons name={open ? "chevron-down" : "chevron-right"} size={14} color={p.faint} />
      </Pressable>
      {!open && current && currentMeta ? (
        <Text numberOfLines={1} style={{ paddingLeft: 33, paddingBottom: 3, fontFamily: currentMsgTool ? fonts.body : fonts.mono, fontSize: 11.5, color: p.muted }}>
          {currentMeta.label}{currentMsgTool ? ` · ${currentMsgTool.statusLabel}` : ""}{currentSummary ? ` · ${currentSummary}` : ""}
        </Text>
      ) : !open && activeGroup && thoughtText ? (
        <Text numberOfLines={1} style={{ paddingLeft: 33, paddingBottom: 3, fontSize: 11.5, color: p.muted }}>
          {thoughtText}
        </Text>
      ) : null}
      {latestTodoItems.length > 0 ? <MobileTodoChecklistCard resetKey={groupId} items={latestTodoItems} /> : null}
      {!open && subs ? children.map((s) => <SubLink key={s.key} s={s} onPress={() => subs.open(s)} />) : null}
      {open ? (
        <View style={{ marginLeft: 14, paddingLeft: 10, marginTop: 3, marginBottom: 4, borderLeftWidth: 2, borderLeftColor: guideColor, gap: 2 }}>
          {hiddenEntryCount > 0 ? (
            <Pressable
              accessibilityRole="button"
              onPress={() => setShowAllSteps(true)}
              style={({ pressed }) => ({
                alignSelf: "flex-start",
                paddingHorizontal: 10,
                paddingVertical: 4,
                marginBottom: 4,
                borderRadius: radius.pill,
                backgroundColor: pressed ? p.surface3 : p.surface2,
                borderWidth: 1,
                borderColor: p.divider,
              })}
            >
              <Text style={{ fontSize: 11.5, fontFamily: fonts.bodySemi, color: p.accentText }}>
                还有更早的 {hiddenEntryCount} 个步骤 · 展开全部
              </Text>
            </Pressable>
          ) : null}
          {visibleEntries?.length ? (
            visibleEntries.map((entry, idx) =>
              entry.kind === "thinking" ? (
                <ThinkingPill
                  key={`${entry.id}-${idx}`}
                  blockId={entry.id}
                  text={entry.text}
                  streaming={entry.streaming}
                  freshLive={entry.freshLive}
                  streamKey={entry.streamKey ?? entry.id}
                  inline
                />
              ) : entry.kind === "note" ? (
                <FoldChip key={`${entry.id}-${idx}`} label={entry.summary} icon="information-outline" body={entry.text} a11y={`系统提醒：${entry.summary}`} />
              ) : (
                <ToolCard key={entry.item.id} call={entry.item.call} result={entry.item.result} orphaned={entry.item.orphaned} bare />
              ),
            )
          ) : (
            <>
              {thoughts?.map((t, i) => (
                <ThinkingPill key={`th-${i}`} blockId={groupId ? `${groupId}:th-${i}` : undefined} text={t} streaming={isThinkingLive && i === thoughts.length - 1} streamKey={groupId ? `${groupId}:th-${i}` : undefined} inline />
              ))}
              {visibleTools.map((r) => (
                <ToolCard key={r.id} call={r.call} result={r.result} orphaned={r.orphaned} bare />
              ))}
              {notes?.map((n, i) => (
                <FoldChip key={`nt-${i}`} label={n.summary} icon="information-outline" body={n.text} a11y={`系统提醒：${n.summary}`} />
              ))}
            </>
          )}
        </View>
      ) : null}
    </View>
  );
});

function SubLink({ s, onPress }: { s: SubSession; onPress: () => void }) {
  const p = usePalette();
  const chip = tacticalChipLook(
    p,
    s.status === "working" ? "sky"
      : s.status === "done" ? "jade"
      : s.status === "failed" ? "vermilion"
      : s.status === "waiting" || s.status === "approval" || s.status === "review" ? "amber"
      : "neutral",
  );
  return (
    <Pressable
      testID={`mobile-sub-task-chip-${s.key}`}
      accessibilityRole="button"
      accessibilityLabel={`查看子 agent 对话，${SUB_STATUS[s.status]}`}
      onPress={onPress}
      style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 7, minHeight: 28, marginHorizontal: space.sm, marginBottom: space.xs, paddingHorizontal: 10, paddingVertical: 5, borderRadius: 8, borderWidth: 1, borderColor: chip.border, backgroundColor: pressed ? chip.pressedBg : chip.bg, transform: [{ scale: pressed ? 0.97 : 1 }] })}
    >
      <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: chip.dot }} />
      <MaterialCommunityIcons name="robot-outline" size={14} color={p.muted} />
      <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: p.ink, fontFamily: fonts.bodySemi, fontSize: 12.5 }}>查看子 agent 对话</Text>
      <Text style={{ color: chip.dot, fontFamily: fonts.monoBold, fontSize: 11 }}>{SUB_STATUS[s.status]}</Text>
      <MaterialCommunityIcons name="arrow-top-right" size={13} color={p.faint} />
    </Pressable>
  );
}

const ModelSwitchBanner = memo(function ModelSwitchBanner({ label, ts }: { label: string; ts: number }) {
  const p = usePalette();
  const chip = tacticalChipLook(p, "sky");
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingVertical: 2 }}>
      <View style={{ flex: 1, height: 1, backgroundColor: p.divider }} />
      <View style={{ flexDirection: "row", alignItems: "center", gap: 5, maxWidth: "82%", minHeight: 26, backgroundColor: chip.bg, borderWidth: 1, borderColor: chip.border, borderRadius: 8, paddingHorizontal: 9, paddingVertical: 3 }}>
        <View style={{ width: 5.5, height: 5.5, borderRadius: 3, backgroundColor: chip.dot }} />
        <ModelBrandIcon model={label} size={13} color={p.muted} />
        <Text numberOfLines={1} style={{ flexShrink: 1, color: p.ink, fontSize: 11.5, fontFamily: fonts.bodySemi }}>{label}</Text>
        <Text style={{ color: p.faint, fontSize: 10.5, fontFamily: fonts.mono }}>{clock(ts)}</Text>
      </View>
      <View style={{ flex: 1, height: 1, backgroundColor: p.divider }} />
    </View>
  );
});

const CompactNoticeDivider = memo(function CompactNoticeDivider({ summary, ts }: { summary: string; ts: number }) {
  const p = usePalette();
  const chip = tacticalChipLook(p, "neutral");
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingVertical: 2 }}>
      <View style={{ flex: 1, height: 1, backgroundColor: p.divider }} />
      <View style={{ flexDirection: "row", alignItems: "center", gap: 5, maxWidth: "82%", minHeight: 26, backgroundColor: chip.bg, borderWidth: 1, borderColor: chip.border, borderRadius: 8, paddingHorizontal: 9, paddingVertical: 3 }}>
        <View style={{ width: 5.5, height: 5.5, borderRadius: 3, backgroundColor: chip.dot }} />
        <MaterialCommunityIcons name="arrow-collapse-vertical" size={12.5} color={p.muted} />
        <Text numberOfLines={1} style={{ flexShrink: 1, color: p.ink, fontSize: 11.5, fontFamily: fonts.bodySemi }}>{summary || "上下文已压缩"}</Text>
        {ts > 0 ? <Text style={{ color: p.faint, fontSize: 10.5, fontFamily: fonts.mono }}>{clock(ts)}</Text> : null}
      </View>
      <View style={{ flex: 1, height: 1, backgroundColor: p.divider }} />
    </View>
  );
});

const SessionClearedDivider = memo(function SessionClearedDivider({ label, ts }: { label: string; ts: number }) {
  const p = usePalette();
  const chip = tacticalChipLook(p, "jade");
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingVertical: 2 }}>
      <View style={{ flex: 1, height: 1, backgroundColor: p.divider }} />
      <View style={{ flexDirection: "row", alignItems: "center", gap: 5, maxWidth: "82%", minHeight: 26, backgroundColor: chip.bg, borderWidth: 1, borderColor: chip.border, borderRadius: 8, paddingHorizontal: 9, paddingVertical: 3 }}>
        <View style={{ width: 5.5, height: 5.5, borderRadius: 3, backgroundColor: chip.dot }} />
        <MaterialCommunityIcons name="eraser" size={12.5} color={p.muted} />
        <Text numberOfLines={1} style={{ flexShrink: 1, color: p.ink, fontSize: 11.5, fontFamily: fonts.bodySemi }}>{label || "已开启新对话"}</Text>
        {ts > 0 ? <Text style={{ color: p.faint, fontSize: 10.5, fontFamily: fonts.mono }}>{clock(ts)}</Text> : null}
      </View>
      <View style={{ flex: 1, height: 1, backgroundColor: p.divider }} />
    </View>
  );
});

/**
 * The strip under the newest message: the working badge or the waiting status, then the space above the
 * composer. It is the list's first row (the list is inverted) rather than its header, so when it
 * changes the rows are laid out again like for any other row, and a reader's place is kept across it.
 */
type EndRow = {
  type: "end";
  id: string;
  working: boolean;
  since?: number;
  turnKey?: string;
  lastUserTurnTsMs?: number;
  awaiting: boolean;
  inset: number;
  onStop?: () => void;
  stopping?: boolean;
};
type DateDividerRow = {
  type: "date_divider";
  id: string;
  dayKey: string;
  label: string;
  ts: number;
};
type ListRow = Row | EndRow | DateDividerRow;
const END_ID = "\u0000end";

const ChatDateDividerRow = memo(function ChatDateDividerRow({ label, dayKey }: { label: string; dayKey: string }) {
  const p = usePalette();
  return <MobileDateDivider label={label} palette={p} testID={`mobile-chat-date-${dayKey}`} />;
});

const ROW_GAP = { height: space.md };

/** Space between chat rows; a fixed component, so a list re-render does not remount every separator. */
function RowGap({ leadingItem }: { leadingItem?: ListRow }) {
  return leadingItem?.type === "end" ? null : <View style={ROW_GAP} />;
}

/** FlashList draws a row's separator after the row, which an inverted list turns to the newer side; draw it above. */
const SEPARATOR_ABOVE = { flexDirection: "column-reverse" } as const;
function Cell({ style, ...rest }: ViewProps) {
  return <View {...rest} style={[style, SEPARATOR_ABOVE]} />;
}

/** Android inverts the list by rotating it, which puts the scrollbar on the left; this moves it back (FlatList passes the same). */
const SCROLLBAR_RIGHT = { isInvertedVirtualizedList: true };
/** The chat keeps a reader's place itself (ChatView's keepReading). */
const NO_MVCP = { disabled: true };

const rowType = (r: ListRow) => r.type;

const MobileCommandCard = memo(function MobileCommandCard({ row }: { row: Extract<Row, { type: "command_result" }> }) {
  const ctx = useContext(SubCtx);
  return <MobileCommandCardView row={row} agentKey={ctx?.agentKey} deviceId={ctx?.deviceId} onSwitchToTerminal={ctx?.onSwitchToTerminal} />;
});

const ChatEndRowView = memo(function ChatEndRowView({ item }: { item: EndRow }) {
  const p = usePalette();
  const reducedMotion = useReducedMotionFlag();
  return (
    <View style={{ paddingBottom: item.inset }}>
      {item.working ? (
        <WorkingBadge since={item.since} turnKey={item.turnKey} lastUserTurnTsMs={item.lastUserTurnTsMs} onStop={item.onStop} stopping={item.stopping} />
      ) : item.awaiting ? (
        <View style={{ paddingTop: space.sm }}><CalmWaitingBubble appearance="status" palette={p} reducedMotion={reducedMotion} active /></View>
      ) : null}
    </View>
  );
});

const MobileDeliverableRow = memo(function MobileDeliverableRow({ item }: { item: Extract<Row, { type: "system" }> }) {
  const ctx = useContext(SubCtx); const deliv = parseChatDeliverableEvent({ kind: "system", text: item.text });
  return deliv ? <MobileDeliverableCard item={deliv} directHttpBaseUrl={resolveMobileDeliverableBaseUrl(ctx?.deviceId ? relayLinkMod.getDirectEndpoint(ctx.deviceId) : null)} onOpenPath={(p) => ctx?.onOpenFile?.(toParsedFileTarget(p))} /> : <FoldChip resetKey={item.id} label={item.summary} icon="information-outline" body={item.text} a11y={`系统提醒：${item.summary}`} />;
});
const renderRow: ListRenderItem<ListRow> = ({ item }) => {
  switch (item.type) {
    case "end":
      return <ChatEndRowView item={item} />;
    case "date_divider":
      return <ChatDateDividerRow label={item.label} dayKey={item.dayKey} />;
    case "peer":
      return <PeerMessageRow row={item} />;
    case "user":
      // Row text stays as the transcript has it (send matching needs the paste boundaries); show it without paste tags.
      return <UserBubble rowId={item.eventId ?? item.id} text={unwrapPastedContent(item.text).text} attachments={item.attachments} injected={item.injected} ts={item.ts} pictures={item.pictures} />;
    case "pending":
      return <UserBubble text={item.text} pictures={item.pictures} send={item.send} agentKey={item.agentKey} />;
    case "terminal_queued":
      return <UserBubble text={item.text} badge="终端排队中 · 本轮结束后自动处理" />;
    case "tools":
      return (
        <ToolGroup
          groupId={item.id}
          items={item.items}
          thoughts={item.thoughts}
          notes={item.notes}
          entries={item.entries}
          latestThought={item.latestThought}
          streamingThinking={item.streamingThinking}
          defaultOpen={item.defaultOpen}
          hasFollowingAssistant={item.hasFollowingAssistant}
          categorySummary={item.categorySummary}
        />
      );
    case "assistant":
      return (
        <AssistantBlock
          rowId={item.id}
          text={item.text}
          ts={item.ts}
          model={item.model}
          streaming={item.streaming}
          liveTail={item.liveTail}
          freshLive={item.freshLive}
          streamKey={item.streamKey ?? item.id}
        />
      );
    case "thinking":
      return (
        <ThinkingPill
          blockId={item.id}
          text={item.text}
          defaultOpen={item.defaultOpen}
          streaming={item.streaming}
          freshLive={item.freshLive}
          streamKey={item.streamKey ?? item.id}
        />
      );
    case "tool":
      return <ToolCard call={item.call} result={item.result} orphaned={item.orphaned} />;
    case "command_result":
      return <MobileCommandCard row={item} />;
    case "compact_notice":
      return <CompactNoticeDivider summary={item.summary} ts={item.ts} />;
    case "session_cleared":
      return <SessionClearedDivider label={item.label} ts={item.ts} />;
    case "turn_end":
      return null;
    case "model_switch":
      return <ModelSwitchBanner label={item.label} ts={item.ts} />;
    case "system":
      return <MobileDeliverableRow item={item} />;
  }
};


// ---------------------------------------------------------------------------
// Chat view
// ---------------------------------------------------------------------------

type ChatViewProps = {
  agent: Agent;
  search?: AgentSearchTarget;
  active: boolean;
  bottomInset: number;
  /** Read a subagent session of this agent instead of its own. */
  sub?: string;
  /** Known number of children of the session on screen (enables `session.children`). */
  childCount?: number;
  trail?: Crumb[];
  onSwitchToTerminal?: () => void;
  onOpenFile?: (target: ParsedFileTarget, meta?: { siblingImages?: ParsedFileTarget[] }) => void;
  onRewindToMessage?: (eventId: string) => void;
};

function sameChatViewProps(prev: ChatViewProps, next: ChatViewProps): boolean {
  return (
    prev.active === next.active && prev.search === next.search &&
    prev.bottomInset === next.bottomInset &&
    prev.sub === next.sub &&
    prev.childCount === next.childCount &&
    prev.trail === next.trail &&
    prev.onSwitchToTerminal === next.onSwitchToTerminal &&
    prev.onOpenFile === next.onOpenFile &&
    prev.onRewindToMessage === next.onRewindToMessage &&
    sameChatViewAgentFields(prev.agent, next.agent)
  );
}

export const ChatView = memo(function ChatView({
  agent, search,
  active,
  bottomInset,
  sub,
  childCount,
  trail = [],
  onSwitchToTerminal,
  onOpenFile,
  onRewindToMessage,
}: ChatViewProps) {
  if (agent.isShell && !agent.sessionKey && !sub) {
    return <ShellChatView agent={agent} active={active} bottomInset={bottomInset} />;
  }
  return (
    <SessionChatView
      agent={agent} search={search}
      active={active}
      bottomInset={bottomInset}
      sub={sub}
      childCount={childCount}
      trail={trail}
      onSwitchToTerminal={onSwitchToTerminal}
      onOpenFile={onOpenFile}
      onRewindToMessage={onRewindToMessage}
    />
  );
}, sameChatViewProps);

function ShellChatView({ agent, active, bottomInset }: { agent: Agent; active: boolean; bottomInset: number }) {
  const p = usePalette();
  const reducedMotion = useReducedMotionFlag();
  const scrollRef = useRef<ComponentRef<typeof ScrollView>>(null);
  const { keyboardOpen } = useKeyboardState();
  const prevKbOpenRef = useRef(keyboardOpen);
  const [liveScreen, setLiveScreen] = useState<string>("");
  const sendsAll = usePending((s) => s.byAgent[agent.key]);
  const patchSend = usePending((s) => s.update);
  const hasRecentSend = Boolean(sendsAll?.some((s) => Date.now() - s.ts < 15_000));
  const shellBaselineTurnCountRef = useRef<Map<string, number>>(new Map());

  useEffect(() => {
    const opened = keyboardOpen && !prevKbOpenRef.current;
    prevKbOpenRef.current = keyboardOpen;
    if (!opened || !active) return;
    const raf = requestAnimationFrame(() => {
      scrollRef.current?.scrollToEnd({ animated: false });
    });
    return () => cancelAnimationFrame(raf);
  }, [keyboardOpen, active]);

  const q = useQuery({
    queryKey: ["terminal.read", agent.key],
    queryFn: () => call(agent.deviceId, "terminal.read", { agent: agent.key, lines: 200 }),
    enabled: active,
    refetchInterval: active ? (hasRecentSend ? 1500 : 4000) : false,
  });

  useEffect(() => {
    setLiveScreen("");
    shellBaselineTurnCountRef.current.clear();
  }, [agent.key]);

  useEffect(() => {
    if (!active) return;
    return subscribe(
      agent.deviceId,
      "terminal",
      { agent: agent.key, history: 180 },
      (ev) => {
        if (ev?.kind === "terminal" && ev.screen) {
          const s = ev.screen as { text?: string; ansi?: string };
          if (typeof s.text === "string" || typeof s.ansi === "string") {
            setLiveScreen(s.text || s.ansi || "");
          }
        }
      },
      (st) => {
        if (st?.status === "error" || st?.code === "not_found") {
          setLiveScreen("");
        }
      },
    );
  }, [active, agent.deviceId, agent.key]);

  const rawText = liveScreen || q.data?.text || q.data?.ansi || "";
  const parsed = useMemo(() => parseTerminalChatTranscript(rawText), [rawText]);

  const shellRec = useMemo(() => {
    const baselines = shellBaselineTurnCountRef.current;
    const activeIds = new Set<string>();
    for (const s of sendsAll ?? []) {
      activeIds.add(s.id);
      if (!baselines.has(s.id)) {
        // Only count pre-existing turns when the send is brand new; persisted uncertain sends start at 0.
        baselines.set(s.id, s.state === "sending" ? parsed.turns.length : 0);
      }
    }
    for (const id of baselines.keys()) {
      if (!activeIds.has(id)) baselines.delete(id);
    }
    return reconcileShellPendingSends(sendsAll ?? [], parsed.turns, baselines);
  }, [parsed.turns, sendsAll]);

  useEffect(() => {
    if (!shellRec.matchedIds.length) return;
    const matchedSet = new Set(shellRec.matchedIds);
    const matched = sendsAll?.filter((s) => matchedSet.has(s.id) && s.state !== "sent") ?? [];
    for (const m of matched) patchSend(agent.key, m.id, { state: "sent", error: undefined });
    if (shellRec.dropIds.length) forget(agent.key, shellRec.dropIds);
  }, [agent.key, shellRec, patchSend, sendsAll]);

  const unmatchedPending = shellRec.unmatched;

  if (q.isLoading && !rawText) {
    return (
      <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: space.sm }}>
        <PocketSpinner size={26} />
        <Text style={{ color: p.faint, fontSize: 12 }}>正在读取终端输出…</Text>
      </View>
    );
  }

  return (
    <ScrollView
      ref={scrollRef}
      keyboardDismissMode={Platform.OS === "ios" ? "interactive" : "on-drag"}
      keyboardShouldPersistTaps="handled"
      contentContainerStyle={{
        paddingHorizontal: space.lg,
        paddingTop: space.md,
        paddingBottom: bottomInset + MOBILE_CHAT_BOTTOM_CLEARANCE_PX + space.lg,
        gap: space.md,
        flexGrow: 1,
      }}
    >
      {parsed.preambleLines.length > 0 ? (
        <View style={{ backgroundColor: p.surface2, borderRadius: radius.md, borderWidth: 1, borderColor: p.divider, padding: space.md }}>
          <Text selectable style={{ fontFamily: fonts.mono, fontSize: 12, lineHeight: 18, color: p.muted }}>
            {parsed.preambleLines.join("\n")}
          </Text>
        </View>
      ) : null}

      {parsed.turns.map((turn) => (
        <View key={turn.id} style={{ gap: space.xs }}>
          <UserBubble text={turn.command} />
          {turn.outputLines.length > 0 ? (
            <View style={{ alignSelf: "stretch", backgroundColor: p.surface, borderRadius: radius.md, borderWidth: 1, borderColor: p.divider, paddingHorizontal: space.md, paddingVertical: space.sm }}>
              <ScrollView horizontal showsHorizontalScrollIndicator={false}>
                <Text selectable style={{ fontFamily: fonts.mono, fontSize: 12, lineHeight: 18, color: p.ink }}>
                  {turn.outputLines.join("\n")}
                </Text>
              </ScrollView>
            </View>
          ) : turn.completedEmpty ? (
            <View style={{ alignSelf: "flex-start", flexDirection: "row", alignItems: "center", gap: 6, backgroundColor: p.surface2, borderRadius: radius.pill, paddingHorizontal: space.md, paddingVertical: 6, borderWidth: 1, borderColor: p.divider }}>
              <CuteIcon name="done" size={14} color={statusColors("working", p).fg} fill={p.dark ? "transparent" : statusColors("working", p).bg} strokeWidth={2.4} />
              <Text style={{ color: p.muted, fontSize: 12, fontFamily: fonts.bodySemi }}>已执行（无输出）</Text>
            </View>
          ) : agent.status === "blocked" ? null : (
            <CalmWaitingBubble appearance="status" accessibilityLabel="等待输出" palette={p} reducedMotion={reducedMotion} active />
          )}
        </View>
      ))}

      {unmatchedPending.map((item) => (
        <View key={item.id} style={{ gap: space.xs }}>
          <UserBubble text={item.text} send={item} agentKey={agent.key} />
          {canShowPendingResponse(agent.status, item.state === "sent") ? <CalmWaitingBubble appearance="status" palette={p} reducedMotion={reducedMotion} active /> : null}
        </View>
      ))}

      {!parsed.turns.length && !unmatchedPending.length ? (
        <View style={{ flex: 1, justifyContent: "center" }}>
          <EmptyState
            mood="sleepy"
            title="终端对话视图"
            body="直接在这里输入终端命令（如 ls、pwd、git status），命令与输出结果会以对话气泡展示。"
          />
        </View>
      ) : null}
    </ScrollView>
  );
}

function SessionChatView({
  agent, search,
  active,
  bottomInset,
  sub,
  childCount,
  trail = [],
  onSwitchToTerminal,
  onOpenFile,
  onRewindToMessage,
}: ChatViewProps) {
  const p = usePalette();
  const qc = useQueryClient();
  const isDormantAgent = Boolean((agent as Agent & { dormant?: boolean }).dormant);
  const wakeSentForRef = useRef<string | null>(null);
  const exitedToShell = !isDormantAgent && Boolean((agent as Agent & { exitedToShell?: boolean }).exitedToShell);
  const sessionClearedAt = agent.sessionClearedAt;
  const program = (exitedToShell ? "shell" : agentProgram(agent)) ?? undefined;
  // Lazy mount-only initialization: never mutate global SWR LRU or call setState inside render body.
  const [mountSnapshot] = useState(() => {
    const track = createInitialMobileSessionState({
      agentKey: agent.key,
      agentSessionKey: agent.sessionKey,
      program,
      exitedToShell,
      sub,
      sessionClearedAt,
    });
    const swr =
      !track.sessionEnded && !track.sessionCleared
        ? getCachedMobileSessionEvents(agent.key, sub, track.sessionState.session)
        : null;
    return { track, swr };
  });
  const [older, setOlder] = useState<ConvEvent[]>([]);
  const [olderCursor, setOlderCursor] = useState<string | null | undefined>(() =>
    mountSnapshot.swr ? (mountSnapshot.swr.more ? mountSnapshot.swr.olderCursor : null) : undefined,
  );
  const failedOlderCursorRef = useRef<string | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [sessionEndedState, setSessionEnded] = useState(() => mountSnapshot.track.sessionEnded);
  const [sessionClearedState, setSessionCleared] = useState(() => mountSnapshot.track.sessionCleared);
  const [sessionState, setSessionState] = useState<MobileSessionState>(() => mountSnapshot.track.sessionState);
  const transition = resolveMobileSessionTransition(
    sessionState,
    sessionEndedState,
    { agentKey: agent.key, agentSessionKey: agent.sessionKey, program, exitedToShell, sub, sessionClearedAt },
    sessionClearedState,
  );
  const sessionEnded = transition.nextEnded;
  const sessionCleared = transition.nextCleared;
  const session = transition.session;
  useEffect(() => {
    if (transition.stateChanged) setSessionState(transition.nextState);
    if (transition.endedChanged) setSessionEnded(transition.nextEnded);
    if (transition.clearedChanged) setSessionCleared(transition.nextCleared);
  }, [transition.stateChanged, transition.nextState, transition.endedChanged, transition.nextEnded, transition.clearedChanged, transition.nextCleared]);
  const [streamState, setStreamState] = useState<"connecting" | "live" | "stale" | "error">("connecting");
  const linkOnline = useLive((s) => s.link === "online");
  const hostOnline = useLive((s) => s.devices[agent.deviceId]?.online !== false);
  const [hydratedSwr, setHydratedSwr] = useState<{ fromSwr: boolean; count: number }>(() => ({
    fromSwr: Boolean(mountSnapshot.swr && mountSnapshot.swr.events.length > 0),
    count: mountSnapshot.swr?.events.length ?? 0,
  }));
  const canFetchSession = Boolean(sub || session || (!exitedToShell && !sessionCleared && !agent.isShell));
  const initialFetchPlan = resolveMobileInitialFetchPlan({
    hydratedFromSwr: hydratedSwr.fromSwr,
    cachedCount: hydratedSwr.count,
    sessionSwitched: false,
  });
  const [liveEvents, setLiveEvents] = useState<ConvEvent[]>(() => mountSnapshot.swr?.events ?? []);
  const liveEventsRef = useRef<ConvEvent[]>(liveEvents);
  const q = useQuery({
    queryKey: ["session.events", agent.key, sub ?? null, session ?? null],
    queryFn: async () => {
      const delta = extractSessionDeltaAnchor(liveEventsRef.current, session, initialFetchPlan.initialLimit);
      const page = await call(agent.deviceId, "session.events", { agent: agent.key, sub, ...delta, limit: initialFetchPlan.initialLimit });
      return page.delta === true ? applySessionDeltaPage(liveEventsRef.current, session, page) : page;
    },
    enabled: active && canFetchSession,
    retry: (failureCount, err) => shouldAutoRetryMobileColdStartEvents(failureCount, err, liveEventsRef.current.length > 0),
    retryDelay: (attemptIndex) => computeMobileEventsRetryDelayMs(attemptIndex),
    refetchInterval: !active || !canFetchSession || (!linkOnline && streamState !== "live") ? false : streamState === "live" && !!session ? 30_000 : 3000,
  });
  const qSync = resolveMobileQuerySessionSync({
    agentKey: agent.key,
    sub,
    session,
    hasSession: canFetchSession,
    shellExited: transition.shellExited,
    queryData: q.data,
  });
  useEffect(() => {
    liveEventsRef.current = liveEvents;
  }, [liveEvents]);
  const sessionClearedRef = useRef(sessionCleared);
  sessionClearedRef.current = sessionCleared;
  const [clearedNotice, setClearedNotice] = useState<MobileSessionResetNotice | null>(() =>
    !sub ? (getMobileSessionReset(agent.key) ?? null) : null,
  );
  const clearBoundaryRef = useRef<{ ts: number; isHostTs: boolean }>({
    ts: (!sub ? (getMobileSessionReset(agent.key)?.boundaryTs ?? sessionClearedAt) : 0) ?? 0,
    isHostTs: Boolean(!sub && sessionClearedAt),
  });
  const lastClearedAtRef = useRef<number | undefined>(mountSnapshot.track.sessionState.clearedAt);
  const [waitingForSession, setWaitingForSession] = useState(() => !sub && !agent.sessionKey);
  useEffect(() => {
    if (!isDormantAgent) { wakeSentForRef.current = null; return; }
    if (!active || sub || !linkOnline || !hostOnline || wakeSentForRef.current === agent.key) return;
    wakeSentForRef.current = agent.key;
    void (call as (to: string, method: string, params: Record<string, unknown>) => Promise<unknown>)(
      agent.deviceId, "session.wake", { agent: agent.key, reason: "activate" },
    ).catch(() => { wakeSentForRef.current = null; });
  }, [active, agent.deviceId, agent.key, hostOnline, isDormantAgent, linkOnline, sub]);
  const { resSessionKey, sessionSwitchedByPage, effectiveSession, effectivePageData, conv } = qSync;
  const prevSyncedRef = useRef<{
    conv: string;
    page: typeof q.data;
    agentKey: string;
    sub: string | null;
    session: string | null;
  }>({
    conv,
    page: undefined,
    agentKey: agent.key,
    sub: sub ?? null,
    session: effectiveSession ?? null,
  });
  useEffect(() => {
    const prev = prevSyncedRef.current;
    if (!sessionSwitchedByPage && prev.conv === conv && prev.page === effectivePageData) return;
    const nextSub = sub ?? null;
    const nextSession = effectiveSession ?? null;
    const isInitialSessionBind =
      prev.agentKey === agent.key &&
      prev.sub === nextSub &&
      prev.session === null &&
      nextSession !== null;
    const isTrueSwitch =
      prev.agentKey !== agent.key ||
      prev.sub !== nextSub ||
      (prev.session !== null && nextSession !== null && prev.session !== nextSession) ||
      (prev.session !== null && nextSession === null);
    prevSyncedRef.current = { conv, page: effectivePageData, agentKey: agent.key, sub: nextSub, session: nextSession };

    if (sessionSwitchedByPage) {
      setSessionState((cur) => ({
        agentKey: agent.key,
        propSession: cur.agentKey === agent.key ? cur.propSession : agent.sessionKey,
        session: resSessionKey,
        program: cur.program,
        ...(cur.clearedAt !== undefined ? { clearedAt: cur.clearedAt } : {}),
      }));
    }
    const page = qSync.pageEvents;
    if (isTrueSwitch && !isInitialSessionBind) {
      const swrHit =
        !transition.shellExited && !sessionCleared
          ? getCachedMobileSessionEvents(agent.key, sub, effectiveSession)
          : null;
      setHydratedSwr({
        fromSwr: Boolean(swrHit && swrHit.events.length > 0),
        count: swrHit?.events.length ?? 0,
      });
      setOlder([]);
      setOlderCursor(swrHit ? (swrHit.more ? swrHit.olderCursor : null) : undefined);
      failedOlderCursorRef.current = null;
      setStreamState("connecting");
      setLiveEvents((prevEvs) => {
        const base = swrHit && swrHit.events.length > 0 ? swrHit.events : prevEvs.length ? [] : prevEvs;
        if (page === undefined) return base;
        const verdict = reconcileMobileSessionPage(base, page, {
          nextMore: effectivePageData?.more,
          forceReplace: !swrHit,
        });
        return verdict.events;
      });
      return;
    }
    if (page !== undefined) {
      setLiveEvents((prevEvs) => {
        const verdict = reconcileMobileSessionPage(prevEvs, page, {
          nextMore: effectivePageData?.more,
          forceReplace: false,
        });
        if (verdict.resetOlder) {
          sessionGuardRef.current = { ...sessionGuardRef.current, gen: (sessionGuardRef.current.gen ?? 0) + 1 };
          setOlder([]);
          setOlderCursor(undefined);
          failedOlderCursorRef.current = null;
        }
        return verdict.events;
      });
    }
  }, [agent.key, agent.sessionKey, conv, effectivePageData, effectiveSession, qSync.pageEvents, resSessionKey, sessionCleared, sessionSwitchedByPage, sub, transition.shellExited]);
  const sessionGuardRef = useRef<{ agentKey: string; sub: string | null; session: string | null; gen?: number }>({
    agentKey: agent.key,
    sub: sub ?? null,
    session: effectiveSession ?? null,
    gen: 0,
  });
  sessionGuardRef.current = {
    agentKey: agent.key,
    sub: sub ?? null,
    session: effectiveSession ?? null,
    gen: sessionGuardRef.current.gen ?? 0,
  };
  useEffect(() => {
    const existing = !sub ? (getMobileSessionReset(agent.key) ?? null) : null;
    setClearedNotice(existing);
    lastClearedAtRef.current = agent.sessionClearedAt;
    clearBoundaryRef.current = {
      ts: (!sub ? (existing?.boundaryTs ?? agent.sessionClearedAt) : 0) ?? 0,
      isHostTs: Boolean(!sub && agent.sessionClearedAt && !existing),
    };
  }, [agent.key, sub]);
  useEffect(() => {
    if (sub) return;
    if (typeof sessionClearedAt !== "number" || sessionClearedAt <= 0 || sessionClearedAt === lastClearedAtRef.current) return;
    lastClearedAtRef.current = sessionClearedAt;
    clearBoundaryRef.current = { ts: sessionClearedAt, isHostTs: true };
    setHydratedSwr({ fromSwr: false, count: 0 });
    invalidateMobileSessionCache(agent.key);
    setLiveEvents([]);
    setOlder([]);
    setOlderCursor(undefined);
    setSessionEnded(false);
    setSessionCleared(true);
    qc.removeQueries({ queryKey: ["session.events", agent.key] });
    forgetAllForAgent(agent.key);
    useCapturedCommands.getState().clearAgent(agent.key);
    clearMobileQueueForAgent(agent.key);
    const existing = getMobileSessionReset(agent.key);
    setClearedNotice(
      existing && Math.abs(existing.boundaryTs - sessionClearedAt) < 15_000
        ? existing
        : { seq: sessionClearedAt, command: "/clear", boundaryTs: sessionClearedAt, notice: "已开启新对话" },
    );
  }, [agent.key, sub, sessionClearedAt, qc]);
  useEffect(() => {
    if (sub) return;
    return subscribeMobileSessionReset(agent.key, (notice) => {
      lastClearedAtRef.current = notice.boundaryTs;
      clearBoundaryRef.current = { ts: notice.boundaryTs, isHostTs: false };
      setHydratedSwr({ fromSwr: false, count: 0 });
      invalidateMobileSessionCache(agent.key);
      setLiveEvents([]);
      setOlder([]);
      setOlderCursor(undefined);
      setSessionEnded(false);
      setSessionCleared(true);
      setClearedNotice(notice);
      setAnchorId(null);
      scrollGuardRef.current = pinChatScrollAtBottom(scrollGuardRef.current);
      qc.removeQueries({ queryKey: ["session.events", agent.key] });
      setSessionState((prev) => ({
        agentKey: agent.key,
        propSession: prev.agentKey === agent.key ? prev.propSession : agent.sessionKey,
        session: notice.nextSessionKey ?? undefined,
        program: prev.program ?? program,
        clearedAt: notice.boundaryTs,
      }));
    });
  }, [agent.key, agent.sessionKey, program, sub, qc]);
  const [attempt, setAttempt] = useState(0);
  const failures = useRef(0);
  const notFoundRetriesRef = useRef(0);
  const hostClockOffsetMsRef = useRef<number | undefined>(undefined);
  const lastLiveStreamEventAtRef = useRef(Date.now());
  const hasPageDataRef = useRef(q.data !== undefined);
  const flushBufferedRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    hasPageDataRef.current = q.data !== undefined;
    if (q.data !== undefined) flushBufferedRef.current?.();
  }, [conv, q.data]);
  useEffect(() => {
    if (!active || (!session && !sub)) {
      setWaitingForSession(!sub && !session);
      return;
    }
    setWaitingForSession(false);
    let opened = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let pageSettled = hasPageDataRef.current || liveEventsRef.current.length > 0;
    let buffered: ConvEvent[] = [];
    let bufferTimer: ReturnType<typeof setTimeout> | undefined;
    let liveBatch: ConvEvent[] = [];
    let liveFlushTimer: ReturnType<typeof setTimeout> | undefined;
    const flushLiveBatch = () => {
      clearTimeout(liveFlushTimer);
      liveFlushTimer = undefined;
      if (!liveBatch.length) return;
      const batch = liveBatch;
      liveBatch = [];
      setLiveEvents((old) => mergeEvents(old, batch));
    };
    const flushBuffer = () => {
      clearTimeout(bufferTimer);
      bufferTimer = undefined;
      pageSettled = true;
      if (buffered.length) {
        const batch = buffered;
        buffered = [];
        setLiveEvents((old) => mergeEvents(old, batch));
      }
    };
    flushBufferedRef.current = flushBuffer;
    if (!pageSettled) {
      // Wait briefly (200ms max) for the initial lean page so SSE frames merge cleanly without stalling first paint.
      bufferTimer = setTimeout(flushBuffer, MOBILE_INITIAL_SSE_BUFFER_WAIT_MS);
    }
    const stop = subscribe(agent.deviceId, "session", { agent: agent.key, sub }, (event) => {
      if (typeof event?.at === "number" && Number.isFinite(event.at) && event.at > 0) {
        const sample = Date.now() - event.at;
        hostClockOffsetMsRef.current =
          hostClockOffsetMsRef.current === undefined
            ? sample
            : Math.round(hostClockOffsetMsRef.current * 0.7 + sample * 0.3);
      }
      if ((event?.kind === "session" || event?.kind === "session_event") && event.event) {
        lastLiveStreamEventAtRef.current = Date.now();
        const e = event.event as ConvEvent;
        const boundary = clearBoundaryRef.current;
        if (!sub && boundary.ts > 0 && typeof e.ts === "number" && e.ts > 0) {
          const offset = hostClockOffsetMsRef.current ?? 0;
          const stalePreClear = boundary.isHostTs ? e.ts < boundary.ts : e.ts + offset < boundary.ts - 2_000;
          if (stalePreClear) {
            setStreamState("live");
            return;
          }
        }
        if (!pageSettled) {
          buffered.push(e);
          if (hasPageDataRef.current) flushBuffer();
        } else {
          liveBatch.push(e);
          if (!liveFlushTimer) {
            // Coalesce high-frequency streaming partials at 64ms while keeping discrete finalized events snappy at 16ms.
            const isPartialChunk = Boolean((e as { partial?: boolean }).partial);
            liveFlushTimer = isPartialChunk
              ? setTimeout(flushLiveBatch, STREAM_TAIL_COMMIT_INTERVAL_MS)
              : setTimeout(flushLiveBatch, 16);
          }
        }
        setStreamState("live");
      } else if (event?.kind === "session_cleared" && !sub) {
        clearTimeout(bufferTimer);
        clearTimeout(liveFlushTimer);
        bufferTimer = undefined;
        liveFlushTimer = undefined;
        buffered = [];
        liveBatch = [];
        const bTs = typeof event.boundaryTs === "number" && event.boundaryTs > 0 ? event.boundaryTs : Date.now();
        clearBoundaryRef.current = { ts: bTs, isHostTs: typeof event.boundaryTs === "number" && event.boundaryTs > 0 };
        triggerMobileSessionReset(agent.key, {
          command: event.command || "/clear",
          boundaryTs: bTs,
          notice: "已开启新对话",
          nextSessionKey: event.nextSessionKey ?? null,
        });
        setStreamState("live");
      } else if (event?.kind === "session_replace" && !sub) {
        sessionGuardRef.current = { ...sessionGuardRef.current, gen: (sessionGuardRef.current.gen ?? 0) + 1 };
        failedOlderCursorRef.current = null;
        clearTimeout(bufferTimer);
        clearTimeout(liveFlushTimer);
        bufferTimer = undefined;
        liveFlushTimer = undefined;
        buffered = [];
        liveBatch = [];
        const nextEvents = Array.isArray(event.events) ? mergeEvents([], event.events as ConvEvent[]) : [];
        const isClear = event.reason === "clear" || event.reason === "reset";
        const bTs = typeof event.boundaryTs === "number" && event.boundaryTs > 0 ? event.boundaryTs : (event.at || Date.now());
        if (isClear) clearBoundaryRef.current = { ts: bTs, isHostTs: true };
        const nextReplaceCursor = isClear
          ? null
          : event.more === true
            ? (typeof event.nextBefore === "string" && event.nextBefore.trim()
                ? event.nextBefore.trim()
                : nextEvents[0]?.pos ?? null)
            : event.more === false
              ? null
              : nextEvents[0]?.pos ?? undefined;
        setLiveEvents(nextEvents);
        setOlder([]);
        setOlderCursor(nextReplaceCursor);
        setSessionEnded(false);
        const replacementPage = {
          events: nextEvents,
          more: Boolean(!isClear && event.more === true),
          ...(typeof nextReplaceCursor === "string" ? { nextBefore: nextReplaceCursor } : {}),
          ...(event.sessionKey ? { sessionKey: event.sessionKey } : {}),
        };
        const nextSessionKey = event.sessionKey || session || null;
        qc.setQueryData(["session.events", agent.key, sub ?? null, nextSessionKey], replacementPage);
        if ((session ?? null) !== nextSessionKey) {
          qc.setQueryData(["session.events", agent.key, sub ?? null, session ?? null], replacementPage);
        }
        if (isClear) {
          lastClearedAtRef.current = bTs;
          setHydratedSwr({ fromSwr: false, count: 0 });
          invalidateMobileSessionCache(agent.key);
          setSessionCleared(true);
          setClearedNotice({ seq: bTs, command: "/clear", boundaryTs: bTs, notice: "已开启新对话", nextSessionKey: event.sessionKey || null });
        } else if (nextEvents.length > 0) {
          setCachedMobileSessionEvents(agent.key, sub, nextSessionKey, nextEvents, nextReplaceCursor ?? null, {
            more: Boolean(event.more === true),
          });
        }
        setSessionState((prev) => ({
          agentKey: agent.key,
          propSession: prev.agentKey === agent.key ? prev.propSession : agent.sessionKey,
          session: event.sessionKey || undefined,
          program: prev.program ?? program,
          ...(isClear ? { clearedAt: bTs } : prev.clearedAt !== undefined ? { clearedAt: prev.clearedAt } : {}),
        }));
        setStreamState("live");
      } else if (event?.kind === "stale") setStreamState("stale");
      else if (event?.kind === "alive") {
        lastLiveStreamEventAtRef.current = Date.now();
        setStreamState("live");
      }
    }, (state) => {
      const noSession = state.code === "not_found" && !sub;
      let waitingAfterState = noSession;
      let nfShouldWipe = false;
      if (state.code === "not_found" && !sub) {
        const nf = resolveMobileNotFoundAction({
          exitedToShell,
          isShell: Boolean(agent.isShell),
          hasLiveEvents: liveEventsRef.current.length > 0,
          hadActive: Boolean(session || liveEventsRef.current.length > 0),
          cleanCleared: sessionClearedRef.current && !exitedToShell,
        });
        waitingAfterState = nf.waitingForSession;
        nfShouldWipe = nf.shouldWipe;
        if (nf.shouldWipe) {
          setHydratedSwr({ fromSwr: false, count: 0 });
          invalidateMobileSessionCache(agent.key);
          setSessionState((prev) => ({
            agentKey: agent.key,
            propSession: agent.sessionKey,
            session: undefined,
            program: program ?? prev.program,
            ...(prev.clearedAt !== undefined ? { clearedAt: prev.clearedAt } : {}),
          }));
          setLiveEvents([]);
          setOlder([]);
          setOlderCursor(undefined);
          recordMobileSessionEvents(agent.key, []);
        }
        setSessionEnded(nf.sessionEnded);
      }
      setWaitingForSession(waitingAfterState);
      setStreamState(state.status === "open" ? "live" : "error");
      // A stream that reopens after a drop may have missed events; the page query fills them in.
      if (state.status === "open") {
        lastLiveStreamEventAtRef.current = Date.now();
        failures.current = 0;
        notFoundRetriesRef.current = 0;
        clearTimeout(retry);
        retry = undefined;
        setSessionEnded(false);
        if (opened) void q.refetch();
        opened = true;
      } else if (state.code === "not_found") {
        const nfPlan = planTransientNotFoundRetry({
          code: state.code,
          hostOnline: useLive.getState().devices[agent.deviceId]?.online !== false,
          exitedToShell,
          isShell: Boolean(agent.isShell),
          agentAlive: !nfShouldWipe && !sessionClearedRef.current,
          retries: notFoundRetriesRef.current,
        });
        if (nfPlan.retry) {
          notFoundRetriesRef.current += 1;
          retry ??= setTimeout(() => { setStreamState("connecting"); setAttempt((n) => n + 1); }, nfPlan.delayMs);
        }
      } else if (!noSession) {
        const plan = planStreamRetry(state.code, {
          hostOnline: useLive.getState().devices[agent.deviceId]?.online !== false,
          failures: failures.current,
        });
        if (plan.retry) {
          failures.current += 1;
          retry ??= setTimeout(() => { setStreamState("connecting"); setAttempt((n) => n + 1); }, plan.delayMs);
        }
      }
    });
    return () => {
      clearTimeout(retry);
      clearTimeout(bufferTimer);
      clearTimeout(liveFlushTimer);
      if (flushBufferedRef.current === flushBuffer) flushBufferedRef.current = null;
      stop();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, agent.deviceId, agent.key, sub, session, attempt, hostOnline]);
  const prevStreamRecoverRef = useRef({ hostOnline, status: agent.status });
  useEffect(() => {
    const prev = prevStreamRecoverRef.current;
    prevStreamRecoverRef.current = { hostOnline, status: agent.status };
    const hostRecovered = !prev.hostOnline && hostOnline;
    const statusBecameActive = prev.status !== agent.status && (agent.status === "working" || agent.status === "blocked");
    if (active && (session || sub) && streamState === "error" && hostOnline && !exitedToShell && !agent.isShell && (hostRecovered || statusBecameActive)) {
      notFoundRetriesRef.current = 0;
      setStreamState("connecting");
      setAttempt((n) => n + 1);
    }
  }, [active, agent.isShell, agent.status, exitedToShell, hostOnline, session, streamState, sub]);
  const prevLinkOnlineRef = useRef(linkOnline);
  useEffect(() => {
    const becameOnline = !prevLinkOnlineRef.current && linkOnline;
    prevLinkOnlineRef.current = linkOnline;
    if (becameOnline && active && !q.isFetching && canFetchSession) void q.refetch();
    // Only refetch when link actually recovers offline -> online (avoids duplicate mount RPC).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, linkOnline, canFetchSession]);
  useEffect(() => {
    if (!active || !canFetchSession) return;
    let prev = AppState.currentState;
    const subApp = AppState.addEventListener?.("change", (next) => {
      const resumed = prev !== "active" && next === "active";
      prev = next;
      if (resumed && !q.isFetching) void q.refetch();
    });
    return () => subApp?.remove();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, canFetchSession, agent.key, session, sub]);
  useEffect(() => {
    if (!active || !canFetchSession || !linkOnline || streamState !== "live" || !session || agent.status !== "working") {
      return;
    }
    const timer = setInterval(() => {
      if (q.isFetching) return;
      if (Date.now() - lastLiveStreamEventAtRef.current < MOBILE_WORKING_STREAM_STALL_POLL_MS) return;
      lastLiveStreamEventAtRef.current = Date.now();
      void q.refetch();
    }, MOBILE_WORKING_STREAM_STALL_CHECK_MS);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, agent.status, canFetchSession, linkOnline, session, streamState]);
  const kids = useQuery({
    queryKey: ["session.children", agent.key, sub ?? null],
    queryFn: () => call(agent.deviceId, "session.children", { agent: agent.key, sub }),
    enabled: active && (childCount ?? 0) > 0,
    refetchInterval: active && (sub || agent.status === "working") ? 3000 : active ? 10_000 : false,
    retry: false,
  });
  const { openRemote, remotePanel } = useMobileRemoteLinks(agent, active, JSON.stringify([session, sub]), { call, getDirectTransportInfo: relayLinkMod.getDirectTransportInfo, useLive, useSettings });
  const handleLinkPress = useCallback((url: string): boolean => {
    if (!openRemote(url)) return false;
    const target = parseClickableFileTarget(url);
    if (target && onOpenFile) onOpenFile(target);
    else if (/^(?:mailto|tel):/i.test(url.trim())) void Linking.openURL(url).catch(() => {});
    return false;
  }, [onOpenFile, openRemote]);
  const trailRef = useRef(trail);
  trailRef.current = trail;
  const openSubCb = useCallback((s: SubSession) => openSub(agent.key, trailRef.current, s), [agent.key]);
  const [lightboxState, setLightboxState] = useState<{ items: MobileLightboxItem[]; index: number } | null>(null);
  const openLightboxCb = useCallback((items: MobileLightboxItem[], index: number) => {
    if (!items.length) return;
    setLightboxState({ items, index });
  }, []);
  const openMarkdownImage = useCallback((uri: string, name: string) => {
    openLightboxCb([{ id: uri, uri, name }], 0);
  }, [openLightboxCb]);
  const { deviceId: imageDevice, key: imageAgent, cwd: imageRoot } = agent;
  const renderMarkdownImage = useCallback(({ src, alt }: { src: string; alt: string }) => (
    resolveMobileRemoteLink(src).kind !== "other" ?
    <PocketButton variant="soft" onPress={() => handleLinkPress(src)}>在来源电脑查看图片</PocketButton> :
    <DocumentImage key={imageReadKey(imageDevice, imageAgent, imageRoot ?? "")}
      host={{ deviceId: imageDevice, key: imageAgent, cwd: imageRoot }} src={src} alt={alt}
      openFile={(file) => onOpenFile?.(file)} openImage={openMarkdownImage} />
  ), [imageDevice, imageAgent, imageRoot, onOpenFile, openMarkdownImage, handleLinkPress]);
  const byCall = useMemo(() => {
    const list = kids.data?.sessions;
    if (!list || list.length === 0) return EMPTY_SUB_CALL_MAP;
    const map = new Map<string, SubSession>();
    for (const s of list) if (s.parentCall) map.set(s.parentCall, s);
    return map.size > 0 ? map : EMPTY_SUB_CALL_MAP;
  }, [kids.data?.sessions]);
  const chatRetryGuardRef = useRef(createMobileRetryIdempotencyGuard());
  const streamRowsRef = useRef<Row[]>([]);
  const [retryingRowId, setRetryingRowId] = useState<string | null>(null);
  const [retryToast, setRetryToast] = useState<string | null>(null);
  const [switchRowState, setSwitchRowState] = useState<{ rowId: string; promptText: string } | null>(null);
  const [switchChoices, setSwitchChoices] = useState<MobileModelSwitchChoice[]>([]);
  const [switchLoading, setSwitchLoading] = useState(false);
  const [switchSubmitting, setSwitchSubmitting] = useState(false);

  const handleRetryAssistantRow = useCallback((rowId: string) => {
    if (sub) return;
    const source = findRetrySourcePromptForChatRows(streamRowsRef.current, rowId);
    if (!source) { setRetryToast("未找到对应的原提问，请重新输入发送"); return; }
    const guardKey = `${agent.key}:${rowId}`;
    if (!chatRetryGuardRef.current.begin(guardKey)) return;
    setRetryingRowId(rowId);
    void call(agent.deviceId, "terminal.send", { agent: agent.key, text: source.promptText, enter: true, ...(!agent.isShell ? { requireAgent: true } : {}), ...(agent.sessionKey ? { expectedSessionKey: agent.sessionKey } : {}), ...(agent.programPid ? { expectedProgramPid: agent.programPid } : {}) })
      .catch((err) => setRetryToast((err as Error).message || "重试发送失败"))
      .finally(() => {
        chatRetryGuardRef.current.end(guardKey);
        setRetryingRowId((cur) => (cur === rowId ? null : cur));
      });
  }, [agent.deviceId, agent.key, sub]);

  const handleSwitchModelAssistantRow = useCallback((rowId: string) => {
    if (sub) return;
    const source = findRetrySourcePromptForChatRows(streamRowsRef.current, rowId);
    if (!source) { setRetryToast("未找到对应的原提问，请重新输入发送"); return; }
    setSwitchRowState({ rowId, promptText: source.promptText });
    setSwitchLoading(true);
    void call(agent.deviceId, "agent.models", { agent: agent.key })
      .then((res) => {
        const current = (res?.currentModel ?? agent.model ?? "").trim();
        const list = (res?.models ?? []).map((m): MobileModelSwitchChoice => ({
          key: `${m.provider ?? "agent"}:${m.id}`,
          kind: "cloud",
          providerId: m.provider ?? "agent",
          model: m.id,
          label: m.label || m.id,
          subtitle: m.provider || agent.harness || "可用模型",
          isCurrent: Boolean(current) && (m.id === current || m.label === current),
        }));
        setSwitchChoices(list);
      })
      .catch(() => setSwitchChoices([]))
      .finally(() => setSwitchLoading(false));
  }, [agent.deviceId, agent.harness, agent.key, agent.model, sub]);

  const handleSelectAgentModelAndRetry = useCallback((choice: MobileModelSwitchChoice) => {
    if (!switchRowState || choice.kind !== "cloud") return;
    const { rowId, promptText } = switchRowState;
    const guardKey = `${agent.key}:${rowId}`;
    if (!chatRetryGuardRef.current.begin(guardKey)) return;
    setSwitchSubmitting(true);
    setRetryingRowId(rowId);
    void call(agent.deviceId, "agent.setModel", { agent: agent.key, modelId: choice.model })
      .then(() => call(agent.deviceId, "terminal.send", { agent: agent.key, text: promptText, enter: true, ...(!agent.isShell ? { requireAgent: true } : {}), ...(agent.sessionKey ? { expectedSessionKey: agent.sessionKey } : {}), ...(agent.programPid ? { expectedProgramPid: agent.programPid } : {}) }))
      .then(() => setSwitchRowState(null))
      .catch((err) => setRetryToast((err as Error).message || "换模型重试失败"))
      .finally(() => {
        chatRetryGuardRef.current.end(guardKey);
        setSwitchSubmitting(false);
        setRetryingRowId((cur) => (cur === rowId ? null : cur));
      });
  }, [agent.deviceId, agent.key, switchRowState]);

  const traceScopeKey = `${agent.key}:${sub ?? ""}:${transition.nextState.session ?? agent.sessionKey ?? ""}`;
  const subCtx = useMemo(
    () => ({
      byCall,
      open: openSubCb,
      agentKey: agent.key,
      deviceId: agent.deviceId,
      traceScopeKey,
      onSwitchToTerminal,
      onOpenFile,
      onOpenLightbox: openLightboxCb,
      onLinkPress: handleLinkPress,
      onRewindToMessage,
      retryingRowId,
      onRetryAssistantRow: sub ? undefined : handleRetryAssistantRow,
      onSwitchModelAssistantRow: sub ? undefined : handleSwitchModelAssistantRow,
    }),
    [byCall, agent.key, agent.deviceId, traceScopeKey, openSubCb, onSwitchToTerminal, onOpenFile, openLightboxCb, handleLinkPress, onRewindToMessage, retryingRowId, sub, handleRetryAssistantRow, handleSwitchModelAssistantRow],
  );

  const events = useMemo(() => combineOlderAndLiveEvents(older, liveEvents), [older, liveEvents]);
  const eventsRef = useRef(events);
  eventsRef.current = events;
  const swrWriteTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const swrPendingWriteRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (!sub) recordMobileSessionEvents(agent.key, events);
    if (events.length > 0 && !sessionEnded && !sessionCleared && !transition.shellExited) {
      const resolvedCursor =
        olderCursor !== undefined ? olderCursor : q.data?.more ? q.data.nextBefore ?? events[0]?.pos ?? null : null;
      const hasMore = olderCursor === undefined ? Boolean(q.data?.more) : olderCursor !== null;
      const commitSwr = () => {
        swrPendingWriteRef.current = null;
        setCachedMobileSessionEvents(agent.key, sub, effectiveSession ?? null, events, resolvedCursor, { more: hasMore });
      };
      swrPendingWriteRef.current = commitSwr;
      if (swrWriteTimerRef.current !== null) clearTimeout(swrWriteTimerRef.current);
      swrWriteTimerRef.current = setTimeout(() => {
        swrWriteTimerRef.current = null;
        commitSwr();
      }, MOBILE_SWR_WRITE_DEBOUNCE_MS);
    }
  }, [agent.key, sub, effectiveSession, events, olderCursor, q.data?.more, q.data?.nextBefore, sessionEnded, sessionCleared, transition.shellExited]);
  useEffect(() => () => {
    if (swrWriteTimerRef.current !== null) {
      clearTimeout(swrWriteTimerRef.current);
      swrWriteTimerRef.current = null;
    }
    swrPendingWriteRef.current?.();
  }, [agent.key, sub, effectiveSession]);

  // Messages sent from this phone show at once and give way to the session's own copy (lib/outbox).
  const sendsAll = usePending((s) => (sub ? undefined : s.byAgent[agent.key]));
  const hasSends = Boolean(sendsAll?.length);
  const patchSend = usePending((s) => s.update);
  const [followClock, setFollowClock] = useState(() => Date.now());
  const latestSendTs = useMemo(() => {
    if (!sendsAll?.length) return 0;
    let max = 0;
    for (let i = 0; i < sendsAll.length; i += 1) {
      const item = sendsAll[i]!;
      if (item.ts > max) max = item.ts;
      if (item.sentAt && item.sentAt > max) max = item.sentAt;
    }
    return max;
  }, [sendsAll]);
  const chatDisplayMode = useSettings((s) => s.chatDisplayMode);
  const capturedCommands = useCapturedCommands((s) => s.byAgent[agent.key]);
  const foldCacheKey = `${conv}\u0000${chatDisplayMode}`;
  const foldCacheRef = useRef<MobileIncrementalFoldCache | null>(getWarmMobileFoldCache(foldCacheKey));
  const folded = useMemo(() => {
    const prevCache = foldCacheRef.current ?? getWarmMobileFoldCache(foldCacheKey);
    const res = foldMobileConvEventsIncremental(prevCache, events, chatDisplayMode, MOBILE_FOLD_OPTS);
    foldCacheRef.current = res.cache;
    setWarmMobileFoldCache(foldCacheKey, res.cache);
    return res.rows;
  }, [events, chatDisplayMode, foldCacheKey]);
  const convForFollow = useMemo(
    () =>
      folded.map((r) => ({
        type: r.type,
        id: r.id,
        ts: "ts" in r ? r.ts : undefined,
        pos: "pos" in r ? r.pos : r.type === "tool" ? r.call.pos : undefined,
        endPos: r.type === "tools" ? r.endPos : undefined,
        text: "text" in r ? r.text : undefined,
        summary:
          r.type === "system" || r.type === "compact_notice"
            ? r.summary
            : r.type === "command_result"
              ? r.command
              : undefined,
        label: r.type === "model_switch" ? r.label : undefined,
        notes: r.type === "tools" ? r.notes : undefined,
        memberIds:
          r.type === "tools"
            ? [
                ...r.items.map((t) => t.id),
                ...(r.entries?.map((en) => (en.kind === "tool" ? en.item.id : en.id)) ?? []),
              ]
            : undefined,
      })),
    [folded],
  );
  const followNow = hasSends ? Math.max(followClock, latestSendTs) : 0;
  const hostClockOffsetMs = hostClockOffsetMsRef.current;
  const sends = useMemo(
    () =>
      followSends(
        sendsAll ?? [],
        convForFollow,
        { status: agent.status, queued: agent.queued, harness: agent.harness, hostClockOffsetMs },
        followNow,
      ),
    [sendsAll, convForFollow, agent.status, agent.queued, agent.harness, hostClockOffsetMs, followNow],
  );
  useEffect(() => {
    if (!hasSends) return;
    const nextDeadline = computeNextPendingFollowDeadlineMs(sendsAll, sends.awaiting, agent.status, followNow);
    if (nextDeadline === null) return;
    const delayMs = Math.max(
      0,
      Math.min(FOLLOW_MAX_TIMER_DELAY_MS, nextDeadline - Date.now() + FOLLOW_DEADLINE_MARGIN_MS),
    );
    const t = setTimeout(() => setFollowClock(Date.now()), delayMs);
    return () => clearTimeout(t);
  }, [hasSends, sendsAll, sends.awaiting, agent.status, followNow]);
  useEffect(() => {
    for (const x of sends.patches) patchSend(agent.key, x.id, x.patch);
    if (sends.drop.length) forget(agent.key, sends.drop);
  }, [sends, patchSend, agent.key]);

  const appQueued = useMobileQueue((s) => (sub ? EMPTY_MOBILE_QUEUE : (s.byAgent[agent.key] ?? EMPTY_MOBILE_QUEUE)));
  const appQueuedTexts = useMemo(() => appQueued.map((item) => item.text), [appQueued]);
  const rawTerminalQueued = useMemo(
    () =>
      sub
        ? []
        : agent.queuedItems?.length
          ? agent.queuedItems
          : agent.queued && agent.queuedText
            ? [agent.queuedText]
            : [],
    [sub, agent.queued, agent.queuedItems, agent.queuedText],
  );
  const terminalQueuedItems = useMemo(
    () => filterMobileTerminalQueuedItems(rawTerminalQueued, sends.shown, appQueuedTexts, folded),
    [rawTerminalQueued, sends.shown, appQueuedTexts, folded],
  );

  // Inverted list: newest first. Reconciles echoes, interleaves captured commands chronologically,
  // deduplicates Claude /cost double cards, and inserts clean session-reset dividers.
  const rows = useMemo(
    () =>
      interleaveMobileRows({
        folded,
        sends,
        agentKey: agent.key,
        capturedCommands,
        terminalQueuedItems,
        clearedNotice: sub ? null : clearedNotice,
        hostClockOffsetMs,
      }),
    [folded, sends, agent.key, capturedCommands, terminalQueuedItems, sub, clearedNotice, hostClockOffsetMs],
  );
  const turnDiffs = useMemo(() => computeMobileTurnDiffByAnchorRow(rows), [rows]);
  const subCtxWithDiffs = useMemo(() => ({ ...subCtx, turnDiffs }), [subCtx, turnDiffs]);
  const working = !sub && isMobileAgentEffectivelyWorking(agent, events);
  const arrivalTrackerRef = useRef(createLiveArrivalTracker(conv));
  const initialPageSettled = q.data !== undefined || hydratedSwr.fromSwr || Boolean(clearedNotice) || !canFetchSession;
  const freshLiveIds = useMemo(() => {
    const items: LiveArrivalItem[] = [];
    for (const r of folded) {
      if (r.type === "assistant") {
        items.push({ id: r.id, streamable: true, ts: r.ts });
      } else if (r.type === "thinking") {
        items.push({ id: r.id, streamable: true, ts: r.ts });
      } else if (r.type === "tools") {
        items.push({ id: r.id, streamable: false, ts: r.ts });
        if (r.entries) {
          for (const en of r.entries) {
            if (en.kind === "thinking") items.push({ id: en.id, streamable: true, ts: r.ts });
          }
        }
      } else {
        items.push({ id: r.id, streamable: false, ts: "ts" in r ? r.ts : undefined });
      }
    }
    const emptyReady = Boolean(clearedNotice) || (initialPageSettled && hasSends && folded.length === 0);
    const set = updateLiveArrivalTracker(arrivalTrackerRef.current, {
      scopeKey: conv,
      items,
      isWorking: working,
      emptyReady,
      isVisible: active && initialPageSettled,
    });
    return set.size > 0 ? new Set(set) : undefined;
  }, [active, clearedNotice, conv, folded, hasSends, initialPageSettled, working]);
  const streamRows = useMemo(() => {
    const marked = markMobileTailStreaming(rows, working);
    return applyMobileSingleTailFreshLive(marked, freshLiveIds, active, conv, working);
  }, [active, conv, freshLiveIds, rows, working]);
  streamRowsRef.current = streamRows;
  const [stopping, setStopping] = useState(false);
  const stopTurn = useCallback(() => {
    if (stopping) return;
    setStopping(true);
    void call(agent.deviceId, "terminal.interrupt", { agent: agent.key, ...(agent.sessionKey ? { expectedSessionKey: agent.sessionKey } : {}), ...(agent.programPid ? { expectedProgramPid: agent.programPid } : {}) })
      .catch(() => undefined)
      .finally(() => setStopping(false));
  }, [agent.deviceId, agent.key, stopping]);

  const activeTailRow = useMemo(() => findActiveInlineTraceTailRow(streamRows), [streamRows]);
  const hasInlineLiveTrace = hasInlineLiveTraceTail(activeTailRow as never);
  const showBottomWorking = shouldRenderBottomThinkingIndicator({ isWorking: working, tailRow: activeTailRow, hasInlineTraceActive: hasInlineLiveTrace });
  const latestUserRow = useMemo(() => {
    for (let i = 0; i < streamRows.length; i += 1) {
      const r = streamRows[i]!;
      if (r.type === "user" || r.type === "pending") return r;
    }
    return null;
  }, [streamRows]);
  const { keyboardOpen } = useKeyboardState();
  const end = useMemo(
    (): EndRow => ({
      type: "end", id: END_ID, working: showBottomWorking, since: agent.statusSince,
      turnKey: `${conv}:${latestUserRow?.id ?? "idle"}`, lastUserTurnTsMs: latestUserRow?.ts,
      awaiting: canShowPendingResponse(agent.status, !working && !!sends.awaiting), inset: bottomInset + MOBILE_CHAT_BOTTOM_CLEARANCE_PX + (keyboardOpen ? -(bottomInset + MOBILE_CHAT_BOTTOM_CLEARANCE_PX) : 8),
      onStop: !sub ? stopTurn : undefined, stopping,
    }),
    [showBottomWorking, working, agent.status, agent.statusSince, conv, latestUserRow?.id, latestUserRow?.ts, sends.awaiting, bottomInset, keyboardOpen, sub, stopTurn, stopping],
  );
  const more = olderCursor === undefined ? q.data?.more : olderCursor !== null;

  const listRef = useRef<FlashListRef<ListRow>>(null);
  const busyRef = useRef(false);
  const [jumping, setJumping] = useState<{ loaded: number } | null>(null);
  const [capped, setCapped] = useState(false);
  // Inverted list: offset 0 is the newest message. The offset lives in a ref and only crossing
  // an edge or overflow state re-renders, so scrolling stays smooth without per-frame React updates.
  const view = useRef({ y: 0, h: 0, content: 0 });
  const [edges, setEdges] = useState({ bottom: true, top: true, contentHeight: 0, viewportHeight: 0 });
  const scrollGuardRef = useRef<MobileChatScrollGuardState>(createChatScrollGuardState());
  const scrollToBottomTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const beginAnimatedScrollToBottom = useCallback(() => {
    scrollGuardRef.current = beginChatScrollToBottom(scrollGuardRef.current);
    if (scrollToBottomTimerRef.current !== null) clearTimeout(scrollToBottomTimerRef.current);
    scrollToBottomTimerRef.current = setTimeout(() => {
      scrollToBottomTimerRef.current = null;
      scrollGuardRef.current = clearChatScrollToBottom(scrollGuardRef.current);
    }, SCROLL_TO_BOTTOM_GUARD_MS);
    listRef.current?.scrollToOffset({ offset: 0, animated: true });
    setEdges((e) => (e.bottom ? e : { ...e, bottom: true }));
  }, []);
  const prevKbOpenRef = useRef(keyboardOpen);
  useEffect(() => {
    const opened = keyboardOpen && !prevKbOpenRef.current;
    prevKbOpenRef.current = keyboardOpen;
    if (!opened || !active || !scrollGuardRef.current.stick) return;
    scrollGuardRef.current = pinChatScrollAtBottom(scrollGuardRef.current);
    listRef.current?.scrollToOffset({ offset: 0, animated: false });
    const raf = requestAnimationFrame(() => {
      if (scrollGuardRef.current.stick && !isChatScrollGestureActive(scrollGuardRef.current, Date.now())) {
        listRef.current?.scrollToOffset({ offset: 0, animated: false });
      }
    });
    setEdges((e) => (e.bottom ? e : { ...e, bottom: true }));
    return () => cancelAnimationFrame(raf);
  }, [keyboardOpen, active]);
  const latestSend = sendsAll?.[sendsAll.length - 1]?.id;
  const seenSend = useRef(latestSend);
  useEffect(() => {
    const added = latestSend && latestSend !== seenSend.current && sendsAll?.at(-1)?.state === "sending";
    seenSend.current = latestSend;
    if (!added) return;
    const wasAtBottom = scrollGuardRef.current.stick && view.current.y <= MOBILE_CHAT_BOTTOM_OFFSET_THRESHOLD_PX;
    if (!wasAtBottom) {
      beginAnimatedScrollToBottom();
    } else {
      scrollGuardRef.current = pinChatScrollAtBottom(scrollGuardRef.current);
      setEdges((e) => (e.bottom ? e : { ...e, bottom: true }));
    }
  }, [beginAnimatedScrollToBottom, latestSend, sendsAll]);
  const measureEdges = useCallback(() => {
    const { y, h, content } = view.current;
    const bottom = y < 48;
    const top = content <= 0 || h <= 0 || y + h >= content - 48;
    const nextCanScroll = h > 0 && content > h + MOBILE_SCROLL_OVERFLOW_EPSILON_PX;
    if (scrollGuardRef.current.scrollingToBottom && y <= MOBILE_CHAT_BOTTOM_OFFSET_THRESHOLD_PX) {
      scrollGuardRef.current = clearChatScrollToBottom(scrollGuardRef.current);
      if (scrollToBottomTimerRef.current !== null) {
        clearTimeout(scrollToBottomTimerRef.current);
        scrollToBottomTimerRef.current = null;
      }
    }
    setEdges((e) => {
      const prevCanScroll = e.viewportHeight > 0 && e.contentHeight > e.viewportHeight + MOBILE_SCROLL_OVERFLOW_EPSILON_PX;
      if (e.bottom === bottom && e.top === top && prevCanScroll === nextCanScroll) return e;
      return { bottom, top, contentHeight: content, viewportHeight: h };
    });
  }, []);
  const hold = useRef<{ key: string; rel: number } | null>(null);
  const captureHold = useCallback(() => {
    const list = listRef.current;
    if (!list) return;
    const { endIndex } = list.computeVisibleIndices();
    const row = list.props.data?.[endIndex];
    const l = list.getLayout(endIndex);
    hold.current = row && l ? { key: row.id, rel: l.y + l.height + list.getFirstItemOffset() - view.current.y } : null;
  }, []);
  const keepReading = useCallback(() => {
    const list = listRef.current;
    const h = hold.current;
    const nowMs = Date.now();
    if (!list || !h || !canRunChatKeepReading(scrollGuardRef.current, nowMs)) return;
    const at = list.props.data?.findIndex((r) => r.id === h.key) ?? -1;
    const l = at < 0 ? undefined : list.getLayout(at);
    if (!l) return;
    const target = l.y + l.height + list.getFirstItemOffset() - h.rel;
    if (Math.abs(target - view.current.y) < 0.5) return;
    view.current.y = target;
    scrollGuardRef.current = recordChatScrollCorrection(scrollGuardRef.current, nowMs);
    list.scrollToOffset({ offset: target, animated: false });
  }, []);
  const onScroll = useCallback(
    (e: NativeSyntheticEvent<NativeScrollEvent>) => {
      const { contentOffset, layoutMeasurement, contentSize } = e.nativeEvent;
      view.current = { y: contentOffset.y, h: layoutMeasurement.height, content: contentSize.height };
      measureEdges();
      if (shouldCaptureChatHoldOnScroll(scrollGuardRef.current, Date.now())) captureHold();
    },
    [measureEdges, captureHold],
  );
  const onListScrollEndDrag = useCallback(
    (e: NativeSyntheticEvent<NativeScrollEvent>) => {
      scrollGuardRef.current = endChatScrollDrag(scrollGuardRef.current, { offsetY: e.nativeEvent.contentOffset.y, velocityY: e.nativeEvent.velocity?.y, nowMs: Date.now() });
      onScroll(e);
    },
    [onScroll],
  );
  const onListMomentumEnd = useCallback(
    (e: NativeSyntheticEvent<NativeScrollEvent>) => {
      scrollGuardRef.current = endChatScrollMomentum(scrollGuardRef.current, { offsetY: e.nativeEvent.contentOffset.y });
      onScroll(e);
    },
    [onScroll],
  );
  const settle = useCallback(() => {
    const nowMs = Date.now();
    if (nowMs < scrollGuardRef.current.toTopUntilMs) listRef.current?.scrollToEnd({ animated: false });
    else if (shouldSettleChatToBottom(scrollGuardRef.current, view.current.y, nowMs)) {
      listRef.current?.scrollToOffset({ offset: 0, animated: false });
      setEdges((e) => (e.bottom ? e : { ...e, bottom: true }));
      return;
    }
    measureEdges();
  }, [measureEdges]);
  const atBottom = edges.bottom;
  const atTop = !more && edges.top;
  const scrollFab = resolveMobileScrollFabVisibility({
    isAtTop: atTop,
    isAtBottom: atBottom,
    contentHeight: more
      ? Math.max(edges.contentHeight, edges.viewportHeight + MOBILE_SCROLL_OVERFLOW_EPSILON_PX + 1)
      : edges.contentHeight,
    viewportHeight: edges.viewportHeight,
  });
  // Unread: the newest row id when the user left the bottom; rows before it (newer) are new.
  // CLI-P2-04: migrate anchorId if a standalone tool row (`t1`) folds into a `tools` group (`g-t1`).
  const [anchorId, setAnchorId] = useState<string | null>(null);
  const anchorTarget = atBottom ? null : (anchorId ?? rows[0]?.id ?? null);
  const { unread, resolvedAnchorId } = resolveUnreadAnchor(rows, anchorTarget);
  useEffect(() => {
    if (resolvedAnchorId !== anchorId) setAnchorId(resolvedAnchorId);
  }, [anchorId, resolvedAnchorId]);
  // Away from the newest message, rows that arrive wait below until the reader comes back (the jump button
  // counts them): FlashList keeps row sizes by position, so a row inserted under a reader would shift the
  // rows on screen for a frame or two. Rows already shown still grow in place, and keepReading holds the view.
  const data = useMemo((): ListRow[] => {
    const visibleRows = unread ? streamRows.slice(unread) : streamRows;
    const projected = projectInvertedWithDateDividers(visibleRows, (r) => ("ts" in r ? r.ts : undefined));
    const list: ListRow[] = [end];
    for (let i = 0; i < projected.length; i += 1) {
      const entry = projected[i]!;
      list.push(
        entry.kind === "date_divider"
          ? { type: "date_divider", id: entry.key, dayKey: entry.dayKey, label: entry.label, ts: entry.ts }
          : entry.item,
      );
    }
    return list;
  }, [end, streamRows, unread]);

  const mountedRef = useRef(true);
  const jumpTimersRef = useRef<Array<ReturnType<typeof setTimeout>>>([]);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (scrollToBottomTimerRef.current !== null) {
        clearTimeout(scrollToBottomTimerRef.current);
        scrollToBottomTimerRef.current = null;
      }
      for (const timerId of jumpTimersRef.current) clearTimeout(timerId);
      jumpTimersRef.current = [];
    };
  }, []);

  /** Fetch one older page; returns the next cursor (null at the beginning). */
  async function fetchOlder(before: string, limit: number): Promise<{ next: string | null; count: number }> {
    const req = sessionGuardRef.current;
    const reqGen = req.gen ?? 0;
    const res = await call(agent.deviceId, "session.events", { agent: req.agentKey, sub, limit, before });
    if (!mountedRef.current) return { next: null, count: 0 };
    const cur = sessionGuardRef.current;
    if (cur.agentKey !== req.agentKey || cur.sub !== req.sub || cur.session !== req.session || (cur.gen ?? 0) !== reqGen) {
      return { next: null, count: 0 };
    }
    const resSession = res.sessionKey?.trim() || null;
    const expectedSession = req.sub ?? cur.session;
    if (resSession && expectedSession && resSession !== expectedSession) {
      return { next: null, count: 0 };
    }
    // CLI-P1-07: deduplicate overlapping older pages before prepending to avoid duplicate FlashList keys.
    setOlder((o) => prependOlderEvents(o, res.events));
    const next = resolveMobileOlderPageNext({
      more: res.more,
      nextBefore: res.nextBefore,
      beforeCursor: before,
      eventCount: res.events.length,
      fallbackPos: res.events[0]?.pos ?? null,
      allowFilteredEmpty: true,
    });
    failedOlderCursorRef.current = null;
    setOlderCursor(next);
    return { next, count: res.events.length };
  }

  const backfilledConvRef = useRef<string | null>(null);
  const fetchOlderRef = useRef(fetchOlder);
  fetchOlderRef.current = fetchOlder;
  const { marker, cancel: cancelSearch } = useMobileChatSearch({
    search, active, key: agent.key, deviceId: agent.deviceId, sessionKey: effectiveSession, data, events,
    cursor: more ? olderCursor ?? q.data?.nextBefore ?? events[0]?.pos : null,
    loading: loadingOlder || (q.isFetching && !q.data), failed: q.isError || !canFetchSession,
    busy: busyRef, fetchPage: fetchOlderRef, setLoading: setLoadingOlder, list: listRef,
    view, hold, guard: scrollGuardRef, report: setRetryToast, cap: JUMP_CAP,
  });
  useEffect(() => {
    if (!active || !canFetchSession || !more || events.length === 0) return;
    if (events.length >= MOBILE_BACKFILL_EVENTS_LIMIT) return;
    if (backfilledConvRef.current === conv) return;
    const cursor = olderCursor ?? q.data?.nextBefore ?? events[0]?.pos;
    if (!cursor) return;
    const targetConv = conv;
    return scheduleAfterMobileInteractions(getMobileInteractionRunner(), () => {
      if (!mountedRef.current || busyRef.current || backfilledConvRef.current === targetConv) return;
      backfilledConvRef.current = targetConv;
      busyRef.current = true;
      void fetchOlderRef
        .current(cursor, MOBILE_BACKFILL_EVENTS_LIMIT)
        .catch(() => {
          /* scroll-up loadOlder will retry */
        })
        .finally(() => {
          busyRef.current = false;
        });
    });
  }, [active, canFetchSession, conv, events.length, more, olderCursor, q.data?.nextBefore]);

  async function loadOlder() {
    const first = events[0];
    let cursor = olderCursor ?? q.data?.nextBefore ?? first?.pos ?? null;
    if (!cursor || !shouldTriggerMobileLoadOlder({ more, busy: busyRef.current, cursor, failedCursor: failedOlderCursorRef.current })) {
      return;
    }
    busyRef.current = true;
    setLoadingOlder(true);
    try {
      for (let hops = 0; cursor && hops < 8; hops += 1) {
        const r = await fetchOlder(cursor, 120);
        if (r.count > 0 || !r.next || r.next === cursor) break;
        cursor = r.next;
      }
    } catch {
      // Stop spinning on every onEndReached tick for the same failing cursor until cursor/session changes.
      failedOlderCursorRef.current = cursor;
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setLoadingOlder(false);
    }
  }

  /** Load pages (300 each) until the beginning or ~5000 new events, then scroll to the very top. */
  async function jumpToStart() {
    if (busyRef.current || !mountedRef.current) return;
    const req = sessionGuardRef.current;
    const reqGen = req.gen ?? 0;
    busyRef.current = true;
    failedOlderCursorRef.current = null;
    let cursor: string | null = more ? olderCursor ?? q.data?.nextBefore ?? events[0]?.pos ?? null : null;
    let fetched = 0;
    let emptyHops = 0;
    setJumping({ loaded: events.length });
    setCapped(false);
    try {
      while (cursor && fetched < JUMP_CAP && emptyHops < 16) {
        if (!mountedRef.current) return;
        const curBefore = sessionGuardRef.current;
        if (curBefore.agentKey !== req.agentKey || curBefore.sub !== req.sub || curBefore.session !== req.session || (curBefore.gen ?? 0) !== reqGen) {
          return;
        }
        const r = await fetchOlder(cursor, 300);
        if (!mountedRef.current) return;
        const curAfter = sessionGuardRef.current;
        if (curAfter.agentKey !== req.agentKey || curAfter.sub !== req.sub || curAfter.session !== req.session || (curAfter.gen ?? 0) !== reqGen) {
          return;
        }
        fetched += r.count;
        emptyHops = r.count > 0 ? 0 : emptyHops + 1;
        cursor = r.next && r.next !== cursor ? r.next : null;
        setJumping({ loaded: events.length + fetched });
      }
      if (cursor && mountedRef.current) setCapped(true);
    } catch {
      /* show what we have */
    } finally {
      busyRef.current = false;
      if (!mountedRef.current) return;
      setJumping(null);
      scrollGuardRef.current = beginChatJumpToStart(scrollGuardRef.current, Date.now() + 4000);
      hold.current = null;
      const t1 = setTimeout(() => {
        if (!mountedRef.current) return;
        listRef.current?.scrollToEnd({ animated: false });
      }, 120);
      const t2 = setTimeout(() => {
        if (!mountedRef.current) return;
        if (!scrollGuardRef.current.stick && !isChatScrollGestureActive(scrollGuardRef.current, Date.now())) captureHold();
      }, 4100);
      jumpTimersRef.current.push(t1, t2);
    }
  }

  const liveBusyAgent = isMobileLiveBusyAgent({
    exitedToShell,
    isShell: Boolean(agent.isShell),
    status: agent.status,
  });
  const endedForMain = !sub && ((sessionEnded && !liveBusyAgent) || (exitedToShell && !agent.sessionKey));
  const isMainInitialLoading = Boolean(!sub && canFetchSession && !rows.length && !endedForMain && !sessionCleared && !q.isError && (q.isLoading || (q.isFetching && !q.data)));
  const initialLoadingKey = isMainInitialLoading ? conv : null;
  const [revealedLoadingKey, setRevealedLoadingKey] = useState<string | null>(null);
  useEffect(() => { if (!initialLoadingKey) return; const timer = setTimeout(() => setRevealedLoadingKey(initialLoadingKey), MOBILE_INITIAL_LOADING_REVEAL_MS); return () => clearTimeout(timer); }, [initialLoadingKey]);
  const showInitialLoadingPill = Boolean(initialLoadingKey && revealedLoadingKey === initialLoadingKey);
  const mobileEmptyNotice = resolveMobileChatEmptyNotice({
    isSub: Boolean(sub),
    hasRenderedRows: rows.length > 0,
    showEndedRecovery: endedForMain,
    sessionCleared,
    isInitialLoading: sub ? Boolean(!q.isError && (q.isLoading || (q.isFetching && !q.data))) : isMainInitialLoading,
    isQueryError: q.isError,
    queryError: q.error,
    queryData: q.data,
    canFetchSession,
  });
  const handleRetryEvents = useCallback(() => { void q.refetch(); }, [q]);
  const onListContentSizeChange = useCallback((_: number, height: number) => { view.current.content = height; settle(); }, [settle]);
  const onListLayout = useCallback((e: { nativeEvent: { layout: { height: number } } }) => {
    const prevHeight = view.current.h; const nextHeight = e.nativeEvent.layout.height; view.current.h = nextHeight;
    if (shouldPinInvertedChatOnHeightShrink({ prevHeight, nextHeight, stickToBottom: scrollGuardRef.current.stick, gestureActive: isChatScrollGestureActive(scrollGuardRef.current, Date.now()) })) listRef.current?.scrollToOffset({ offset: 0, animated: false });
    settle();
  }, [settle]);
  const onListScrollBeginDrag = useCallback(() => {
    cancelSearch();
    if (scrollToBottomTimerRef.current !== null) { clearTimeout(scrollToBottomTimerRef.current); scrollToBottomTimerRef.current = null; }
    scrollGuardRef.current = beginChatScrollDrag(scrollGuardRef.current);
  }, [cancelSearch]);
  const onListMomentumBegin = useCallback(() => { scrollGuardRef.current = beginChatScrollMomentum(scrollGuardRef.current); }, []);
  const hasNonPendingRows = useMemo(() => rows.some((row) => row.type !== "pending"), [rows]);
  const listFooterElement = useMemo(
    () => more ? (
      <View style={{ alignItems: "center", paddingVertical: space.md, minHeight: 40 }}>{loadingOlder ? <PocketSpinner size={16} /> : null}</View>
    ) : hasNonPendingRows ? (
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingVertical: space.md }}>
        <View style={{ flex: 1, height: 1, backgroundColor: p.divider }} />
        <Text style={{ color: p.faint, fontSize: 11.5 }}>对话开头</Text>
        <View style={{ flex: 1, height: 1, backgroundColor: p.divider }} />
      </View>
    ) : null,
    [hasNonPendingRows, loadingOlder, more, p.divider, p.faint],
  );

  // Pending local messages and streamed events stay visible while a snapshot is loading.
  if (sub && mobileEmptyNotice.kind === "loading") {
    return (
      <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: space.sm }}>
        <PocketSpinner size={28} />
        <Text style={{ color: p.faint, fontSize: 12 }}>正在接收对话…</Text>
      </View>
    );
  }
  if (sub && (mobileEmptyNotice.kind === "events_error" || mobileEmptyNotice.kind === "uniflo_cooldown")) {
    return <MobileChatEmptyNotice descriptor={mobileEmptyNotice} retrying={q.isFetching} onRetry={handleRetryEvents} centered />;
  }
  if (sub && !rows.length) return <EmptyState mood="sleepy" title="还没有对话" />;
  const showEndedRecovery = endedForMain;
  const connectionNote = resolveMobileConnectionNote({
    linkOnline,
    streamState,
    showEndedRecovery,
    waitingForSession,
    isQueryError: q.isError,
    emptyNoticeKind: mobileEmptyNotice.kind,
  });

  const connectionPillPos = useMemo(() => solveComposerFloatingRectAvoidance({
    viewportWidth: 390, viewportHeight: Math.max(240, view.current.h || 640), overlayHeight: 28, preferredAnchor: "top", safeTop: 0, safeBottom: bottomInset + 64, reservedRects: showEndedRecovery ? [{ x: 0, y: 0, width: 390, height: 48 }] : [],
  }), [bottomInset, showEndedRecovery]);
  const { keyboardOpen: chatKbOpen, keyboardHeight: chatKbHeight } = useKeyboardState();

  return (
    <MarkdownWebContext.Provider value={handleLinkPress}><MdImageContext.Provider value={renderMarkdownImage}>
    {remotePanel}
    <SubCtx.Provider value={subCtxWithDiffs}>
      <PocketMobileComposerShell keyboardOpen={chatKbOpen} keyboardHeight={chatKbHeight} swipeToDismiss style={{ flex: 1 }}>
        {showEndedRecovery ? (
          <View style={{ flexShrink: 0, marginTop: 6, marginHorizontal: space.lg, marginBottom: 4, flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.md, paddingVertical: space.xs, borderRadius: radius.md, backgroundColor: p.surface2, borderWidth: 1, borderColor: p.divider }}>
            <MaterialCommunityIcons name="alert-circle-outline" size={16} color={p.accentText} />
            <Text style={{ flex: 1, minWidth: 0, color: p.ink, fontSize: 12 }}>终端会话已退出，旧记录已清空</Text>
            {onSwitchToTerminal ? <PocketButton variant="soft" onPress={onSwitchToTerminal}>查看终端</PocketButton> : null}
          </View>
        ) : !sub && sessionCleared && !rows.length ? (
          <Text style={{ textAlign: "center", color: p.muted, fontSize: 12, paddingVertical: space.sm }}>已开启新对话</Text>
        ) : !sub && (mobileEmptyNotice.kind === "events_error" || mobileEmptyNotice.kind === "uniflo_cooldown") ? (
          <MobileChatEmptyNotice descriptor={mobileEmptyNotice} retrying={q.isFetching} onRetry={handleRetryEvents} onSwitchToTerminal={onSwitchToTerminal} />
        ) : showInitialLoadingPill ? (
          <View pointerEvents="none" style={{ flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6, paddingVertical: space.sm }}>
            <PocketSpinner size={12} color={p.muted} />
            <Text style={{ color: p.faint, fontSize: 12 }}>正在同步对话…</Text>
          </View>
        ) : null}
        <MobileSearchContext.Provider value={marker}>
        <FlashList
          ref={listRef}
          // Inverted, so the list opens at the newest message and holds it while a reply streams in.
          inverted
          drawDistance={MOBILE_CHAT_FLASHLIST_DRAW_DISTANCE}
          {...SCROLLBAR_RIGHT}
          data={data}
          keyExtractor={extractListRowKey}
          renderItem={renderRow}
          getItemType={rowType}
          ItemSeparatorComponent={RowGap}
          CellRendererComponent={Cell}
          maintainVisibleContentPosition={NO_MVCP}
          onCommitLayoutEffect={keepReading}
          contentContainerStyle={CHAT_LIST_CONTENT_STYLE}
          // Inverted: the list "end" is the top of the conversation. Older pages append there,
          // so what is on screen keeps its place.
          onEndReached={loadOlder}
          onEndReachedThreshold={1.5}
          onScroll={onScroll}
          scrollEventThrottle={CHAT_SCROLL_EVENT_THROTTLE_MS}
          onContentSizeChange={onListContentSizeChange}
          onLayout={onListLayout}
          onScrollBeginDrag={onListScrollBeginDrag}
          onScrollEndDrag={onListScrollEndDrag}
          onMomentumScrollBegin={onListMomentumBegin}
          onMomentumScrollEnd={onListMomentumEnd}
          ListFooterComponent={listFooterElement}
          keyboardDismissMode={Platform.OS === "ios" ? "interactive" : "on-drag"}
          keyboardShouldPersistTaps="handled"
        />
        </MobileSearchContext.Provider>
        <View pointerEvents="box-none" style={{ position: "absolute", right: 6, bottom: bottomInset + space.sm, alignItems: "flex-end", gap: 6 }}>
          {jumping ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6, backgroundColor: p.surface, borderRadius: radius.pill, paddingHorizontal: space.md, minHeight: 32, borderWidth: 1, borderColor: p.divider }}>
              <PocketSpinner size={12} />
              <Text style={{ color: p.muted, fontSize: 12 }}>正在往前翻，已载入 {jumping.loaded} 条</Text>
            </View>
          ) : null}
          {scrollFab.showTop && !jumping ? (
            <JumpButton icon="arrow-collapse-up" label="到开头" onPress={jumpToStart} />
          ) : null}
          {scrollFab.showBottom ? (
            <JumpButton
              icon="arrow-collapse-down"
              label={unread ? `到最新，${unread} 条新消息` : "到最新"}
              badge={unread}
              onPress={beginAnimatedScrollToBottom}
            />
          ) : null}
        </View>
        {/* Quiet is not broken: only say so when the link is down or the computer reports it cannot read the session. */}
        {connectionNote ? (
          <View pointerEvents="none" style={{ position: "absolute", top: connectionPillPos.top, alignSelf: "center", paddingHorizontal: 10, minHeight: 24, justifyContent: "center", borderRadius: radius.pill, backgroundColor: p.surface2 }}>
            <Text style={{ color: p.faint, fontSize: 11 }}>{connectionNote}</Text>
          </View>
        ) : null}
        <PocketToast
          visible={capped || Boolean(retryToast)}
          message={retryToast ?? `对话太长，只载入了最近约 ${JUMP_CAP} 条，这里是已载入部分的开头`}
          tone={retryToast ? "error" : "info"}
          duration={2800}
          bottom={bottomInset + 64}
          onDismiss={() => { setCapped(false); setRetryToast(null); }}
        />
        <MobileSwitchModelRetrySheet
          visible={switchRowState !== null}
          palette={p}
          choices={switchChoices}
          loading={switchLoading}
          submitting={switchSubmitting}
          onSelect={handleSelectAgentModelAndRetry}
          onDismiss={() => setSwitchRowState(null)}
        />
        <MobileLightboxModal
          visible={lightboxState !== null}
          items={lightboxState?.items ?? []}
          index={lightboxState?.index ?? 0}
          onIndexChange={(next) => setLightboxState((prev) => (prev ? { ...prev, index: next } : null))}
          onClose={() => setLightboxState(null)}
        />
      </PocketMobileComposerShell>
    </SubCtx.Provider>
    </MdImageContext.Provider></MarkdownWebContext.Provider>
  );
}

const JUMP_CAP = 5000;
const MOBILE_SWR_WRITE_DEBOUNCE_MS = 600;
const SCROLL_TO_BOTTOM_GUARD_MS = 600;
/** Refresh interval for the isolated working elapsed leaf ticker (0 parent Chat re-renders). */
const WORKING_ELAPSED_TICK_MS = 1_000;
/** Stall-recovery cadence when a working agent receives no live SSE frames on Mobile. */
const MOBILE_WORKING_STREAM_STALL_POLL_MS = 6_000;
const MOBILE_WORKING_STREAM_STALL_CHECK_MS = 3_000;
const EMPTY_SUB_CALL_MAP = new Map<string, SubSession>();
function extractListRowKey(r: ListRow): string { return r.id; }
const MOBILE_FOLD_OPTS: FoldEventsOptions = { isAskResult: (output, questions) => isAskQuestionResultOutput(output, questions) };

/** Isolated 1Hz per-turn elapsed ticker leaf component (resets cleanly per turn; 0 parent re-renders). */
const WorkingElapsedText = memo(function WorkingElapsedText({ since, turnKey, lastUserTurnTsMs }: { since?: number; turnKey?: string; lastUserTurnTsMs?: number }) {
  const p = usePalette();
  const anchorRef = useRef<{ key: string; startedAt: number; prevSec: number }>({ key: turnKey ?? "", startedAt: Date.now(), prevSec: 0 });
  if (anchorRef.current.key !== (turnKey ?? "")) {
    anchorRef.current = { key: turnKey ?? "", startedAt: Date.now(), prevSec: 0 };
  }
  const computeSec = useCallback((isNewTurn: boolean) => {
    const sec = resolveTurnElapsedSec({ active: true, nowMs: Date.now(), turnStartedAtMs: anchorRef.current.startedAt, lastUserTurnTsMs, statusSinceMs: since, prevElapsedSec: anchorRef.current.prevSec, isNewTurn });
    anchorRef.current.prevSec = sec;
    return sec;
  }, [lastUserTurnTsMs, since]);
  const [label, setLabel] = useState(() => formatTurnElapsedCompact(computeSec(true)));
  useEffect(() => {
    const update = (isNewTurn = false) => { const next = formatTurnElapsedCompact(computeSec(isNewTurn)); setLabel((prev) => (prev === next ? prev : next)); };
    update(true);
    const t = setInterval(() => update(false), WORKING_ELAPSED_TICK_MS);
    return () => clearInterval(t);
  }, [computeSec, turnKey]);
  return <Text style={{ color: p.muted, fontSize: 12.5, fontFamily: fonts.bodySemi }}>正在思考 · {label}</Text>;
});

/** Flat one-line quiet working progress without a noisy block. */
const WorkingBadge = memo(function WorkingBadge({ since, turnKey, lastUserTurnTsMs, onStop, stopping }: { since?: number; turnKey?: string; lastUserTurnTsMs?: number; onStop?: () => void; stopping?: boolean }) {
  const p = usePalette();
  const reducedMotion = useReducedMotionFlag();
  const stopChip = tacticalChipLook(p, "vermilion");
  return (
    <View accessibilityLiveRegion="polite" style={{ flexDirection: "row", alignItems: "center", gap: 7, paddingTop: space.sm, paddingHorizontal: 4, paddingRight: 14 }}>
      <PocketQuietProgressLine visible label="处理中" palette={p} reducedMotion={reducedMotion} testID="mobile-chat-working-quiet-pill" />
      <WorkingElapsedText since={since} turnKey={turnKey} lastUserTurnTsMs={lastUserTurnTsMs} />
      {onStop ? (
        <Pressable accessibilityRole="button" accessibilityLabel="停止当前轮" disabled={stopping} onPress={onStop} hitSlop={6} style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 5, minHeight: 26, paddingHorizontal: 9, borderRadius: 8, borderWidth: 1, borderColor: stopChip.border, backgroundColor: pressed ? stopChip.pressedBg : stopChip.bg, opacity: stopping ? 0.55 : 1, marginLeft: "auto", transform: [{ scale: pressed ? 0.97 : 1 }] })}>
          <View style={{ width: 6.5, height: 6.5, borderRadius: 2, backgroundColor: stopChip.dot }} />
          <Text style={{ color: p.ink, fontFamily: fonts.bodySemi, fontSize: 11.5 }}>停止</Text>
        </Pressable>
      ) : null}
    </View>
  );
});

/** Compact 32x32 translucent edge-hugging scroll capsule for chat "到开头 / 到最新" jumps. */
function JumpButton({ icon, label, badge, onPress }: { icon: "arrow-collapse-up" | "arrow-collapse-down"; label: string; badge?: number; onPress: () => void }) {
  const p = usePalette();
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={label} onPress={onPress} hitSlop={6} style={({ pressed }) => ({ width: 32, height: 32, borderRadius: 16, alignItems: "center", justifyContent: "center", backgroundColor: pressed ? p.surface3 : p.surface, borderWidth: 1, borderColor: p.lineSoft, opacity: pressed ? 0.96 : 0.84, shadowColor: p.shadow, shadowOpacity: p.dark ? 0 : 0.1, shadowRadius: 4, shadowOffset: { width: 0, height: 1 }, elevation: p.dark ? 0 : 1 })}>
      <MaterialCommunityIcons name={icon} size={15} color={p.muted} />
      {badge ? (
        <View style={{ position: "absolute", top: -4, right: -4, minWidth: 16, height: 16, borderRadius: 8, paddingHorizontal: 4, alignItems: "center", justifyContent: "center", backgroundColor: p.primary, borderWidth: 1.5, borderColor: p.surface }}>
          <Text style={{ color: p.onPrimary, fontFamily: fonts.monoBold, fontSize: 9.5 }}>{badge > 99 ? "99+" : badge}</Text>
        </View>
      ) : null}
    </Pressable>
  );
}
