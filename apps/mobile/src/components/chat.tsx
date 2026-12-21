import { PeerMessageRow } from "./PeerMessageRow";
import { createContext, memo, useCallback, useContext, useEffect, useMemo, useRef, useState, type ComponentRef } from "react";
import * as ReactNative from "react-native";
import {
  AccessibilityInfo,
  Animated,
  AppState,
  Image,
  Linking,
  Platform,
  Pressable,
  ScrollView,
  View,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type ViewProps,
} from "react-native";
import { FlashList, type FlashListRef, type ListRenderItem } from "@shopify/flash-list";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import * as Clipboard from "expo-clipboard";
import * as Haptics from "expo-haptics";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  extractAskQuestionAnswers,
  extractTodoListFromEvents,
  isAskQuestionResultOutput,
  isQuestionToolName,
  parseAskQuestionInput,
  summarizeAskQuestionAnswer,
  unwrapPastedContent,
  agentProgram,
  type Agent,
  type ConvEvent,
  type SubSession,
} from "@herdr-pocket/protocol";
import { call, subscribe } from "../lib/relay";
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
import { followSends, forget, forgetAllForAgent, useCapturedCommands } from "../lib/outbox";
import { isMobileSlashText } from "../lib/mobileChatDedup";
import { clearMobileQueueForAgent, recordMobileSessionEvents, useMobileQueue, type MobileQueuedPrompt } from "../lib/chatQueue";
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
  extractMobileTodoEntries,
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
  syncCollapsibleDefaultOpen,
  toggleCollapsibleOpen,
  updateLiveArrivalTracker,
  useSmoothStreamText,
  type CollapsibleToggleState,
  type LiveArrivalItem,
} from "../lib/smoothStream";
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
import {
  VIEWPORT_HEIGHT_EPSILON_PX,
  activateViewportAnchorForTurn,
  clearViewportAnchor,
  computeViewportAnchorMetrics,
  createChatViewportAnchorState,
  findEchoedCanonicalIdForPendingSend,
  markUserScrolledAway,
  resolveInvertedTurnAnchorRow,
  updateActiveTurnHeight,
  updateViewportHeight,
  type ChatViewportAnchorState,
} from "../lib/chatViewportAnchor";
import { openSub, SUB_STATUS, type Crumb } from "../lib/subnav";
import { parseTerminalChatTranscript } from "../lib/terminalChat";
import { usePalette } from "../theme/theme";
import { fonts, radius, space, statusColors, type Palette } from "../theme/tokens";
import { EmptyState, PocketToast } from "./ui";
import { PocketButton, PocketSpinner } from "./pocket";
import { MobileLightboxModal, type MobileLightboxItem } from "./MobileLightboxModal";
import { MobileTextSelectModal } from "./MobileTextSelectModal";
import { Md, MdImageContext } from "./md";
import { DocumentImage } from "./DocumentImage";
import { imageReadKey, thumbnailProse } from "../lib/documentMedia";
import { ReplyDots, SendMark } from "./outbox";
import { CuteIcon } from "./icons";
import { ModelBrandIcon } from "./ModelBrandIcon";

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
// Tool metadata (folding/merging live in `../lib/chatFold`)
// ---------------------------------------------------------------------------

const MOBILE_TODO_TOOL_NAME_RE =
  /^(?:todo_?write|write_?todos|update_?plan|plan_?update|update_?steps|update_?todo_?list|todo_?list|task_?create|task_?update|todo)$/i;

function isMobileTodoToolName(name: string): boolean {
  const clean = name.trim();
  if (!clean) return false;
  const tail = clean.split(/[:./]/).pop() ?? clean;
  return MOBILE_TODO_TOOL_NAME_RE.test(clean) || MOBILE_TODO_TOOL_NAME_RE.test(tail);
}

function extractMobileToolTodoEntries(name: string, input: unknown): MobileParsedTodoEntry[] {
  if (!isMobileTodoToolName(name)) return [];
  const extracted = extractMobileTodoEntries(input);
  if (extracted.length > 0) return extracted;
  let obj: Record<string, unknown> | null = null;
  if (input && typeof input === "object" && !Array.isArray(input)) {
    obj = input as Record<string, unknown>;
  } else if (typeof input === "string") {
    const trimmed = input.trim();
    if (trimmed.startsWith("{")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          obj = parsed as Record<string, unknown>;
        }
      } catch {
        obj = null;
      }
    }
  }
  if (!obj) return [];
  if (Array.isArray(obj.ops) && obj.ops.length > 0) {
    const opsOut: MobileParsedTodoEntry[] = [];
    for (const rawOp of obj.ops) {
      if (!rawOp || typeof rawOp !== "object" || Array.isArray(rawOp)) continue;
      const rec = rawOp as Record<string, unknown>;
      const nested = extractMobileTodoEntries(rec);
      if (nested.length > 0) {
        opsOut.push(...nested);
        continue;
      }
      const text = String(rec.content ?? rec.subject ?? rec.step ?? rec.description ?? rec.task ?? rec.title ?? "").trim();
      if (!text) continue;
      const status = String(rec.status ?? "").toLowerCase();
      if (status === "deleted" || status === "cancelled") continue;
      const opKind = String(rec.op ?? "").trim().toLowerCase();
      opsOut.push({
        text,
        done: status === "completed" || status === "done" || opKind === "done" || opKind === "complete" || opKind === "completed",
        active: status === "in_progress" || status === "active" || opKind === "start" || opKind === "in_progress",
      });
    }
    if (opsOut.length > 0) return opsOut;
  }
  const singleText = String(obj.subject ?? obj.content ?? obj.title ?? obj.description ?? "").trim();
  if (!singleText) return [];
  const status = String(obj.status ?? "").toLowerCase();
  if (status === "deleted" || status === "cancelled") return [];
  return [
    {
      text: singleText,
      done: status === "completed" || status === "done" || obj.completed === true || obj.done === true,
      active: status === "in_progress" || status === "active",
    },
  ];
}

function friendlyToolMeta(
  name: string,
  p: Palette,
): { label: string; icon: "console-line" | "file-edit-outline" | "file-document-outline" | "magnify" | "web" | "robot-outline" | "format-list-checks" | "wrench-outline"; bg: string; fg: string } {
  const n = name.trim().toLowerCase();
  if (/^(bash|shell|exec|run_command|command|command_status|send_command_input|terminal)$/.test(n)) {
    const c = statusColors("working", p);
    return { label: "执行命令", icon: "console-line", bg: c.bg, fg: c.fg };
  }
  if (/^(read|read_file|view_file|view_file_outline|view_code_item|list_dir|files\.read|files\.list|cat)$/.test(n)) {
    return { label: "读取文件", icon: "file-document-outline", bg: p.dark ? "#22394D" : "#E5F3FF", fg: p.dark ? "#9CD0FA" : "#2D6A9E" };
  }
  if (/^(write|write_file|create_file)$/.test(n)) {
    return { label: "创建文件", icon: "file-edit-outline", bg: p.dark ? "#473026" : "#FFEADF", fg: p.dark ? "#FFB88F" : "#B0522A" };
  }
  if (/^(edit|edit_file|multiedit|apply_patch|replace_file_content|multi_replace_file_content)$/.test(n)) {
    return { label: "修改代码", icon: "file-edit-outline", bg: p.dark ? "#473026" : "#FFEADF", fg: p.dark ? "#FFB88F" : "#B0522A" };
  }
  if (/^(grep|glob|search|grep_search|find_by_name|ripgrep|rg|find)$/.test(n)) {
    return { label: "搜索代码", icon: "magnify", bg: p.dark ? "#22394D" : "#E5F3FF", fg: p.dark ? "#9CD0FA" : "#2D6A9E" };
  }
  if (/^(webfetch|websearch|search_web|read_url_content|fetch)$/.test(n)) {
    return { label: "浏览网页", icon: "web", bg: p.dark ? "#22394D" : "#E5F3FF", fg: p.dark ? "#9CD0FA" : "#2D6A9E" };
  }
  if (/^(task|agent|invoke_subagent|send_message|spawn_agent|subagent)$/.test(n)) {
    return { label: "子任务", icon: "robot-outline", bg: p.accentContainer, fg: p.primary };
  }
  if (isMobileTodoToolName(n)) {
    return { label: "更新清单", icon: "format-list-checks", bg: p.lavenderContainer, fg: p.dusk };
  }
  if (isQuestionToolName(n)) {
    return { label: "向你确认", icon: "format-list-checks", bg: p.accentContainer, fg: p.primary };
  }
  return { label: name, icon: "wrench-outline", bg: p.lavenderContainer, fg: p.dusk };
}

// Step icon & tint styling is provided uniformly by `friendlyToolMeta`.

// ---------------------------------------------------------------------------
// Rows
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
  const base = 15.5 * scale;
  return {
    body: { color: p.ink, fontFamily: fonts.body, fontSize: base, lineHeight: base * 1.55 },
    strong: { fontFamily: fonts.bodyBold, fontWeight: "700" as const },
    em: { fontStyle: "italic" as const },
    heading1: { fontFamily: fonts.cute, fontSize: base * 1.4, lineHeight: base * 1.9, color: p.ink },
    heading2: { fontFamily: fonts.cute, fontSize: base * 1.25, lineHeight: base * 1.7, color: p.ink },
    heading3: { fontFamily: fonts.bodyBold, fontSize: base * 1.1, color: p.ink },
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
    table: { borderColor: p.divider, borderRadius: radius.xs },
    th: { padding: 6 },
    td: { padding: 6, borderColor: p.divider },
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

/** Small tappable chip that expands into a monospace, height-capped, scrollable block. */
const FoldChip = memo(function FoldChip({ label, icon, body, align = "center", a11y }: { label: string; icon: "information-outline" | "paperclip" | "image-outline"; body: string; align?: "center" | "flex-end"; a11y: string }) {
  const p = usePalette();
  const [open, setOpen] = useState(false);
  return (
    <View style={{ alignItems: open ? "stretch" : align, gap: space.xs }}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        accessibilityLabel={`${a11y}，${open ? "点按收起" : "点按展开"}`}
        onPress={() => setOpen((v) => !v)}
        hitSlop={6}
        style={({ pressed }) => ({
          alignSelf: open ? (align === "center" ? "center" : "flex-end") : undefined,
          flexDirection: "row",
          alignItems: "center",
          gap: 4,
          maxWidth: "100%",
          minHeight: 30,
          paddingHorizontal: space.md,
          borderRadius: radius.pill,
          backgroundColor: pressed ? p.surface3 : p.surface2,
          borderWidth: 1,
          borderColor: p.divider,
        })}
      >
        <MaterialCommunityIcons name={icon} size={13} color={p.faint} />
        <Text numberOfLines={1} style={{ flexShrink: 1, color: p.faint, fontSize: 12, fontFamily: fonts.bodySemi }}>
          {label}
        </Text>
        <MaterialCommunityIcons name={open ? "chevron-up" : "chevron-down"} size={14} color={p.faint} />
      </Pressable>
      {open ? (
        <View style={{ backgroundColor: p.surface2, borderRadius: radius.sm, borderWidth: 1, borderColor: p.divider, maxHeight: 280, overflow: "hidden" }}>
          <ScrollView nestedScrollEnabled contentContainerStyle={{ padding: space.md }}>
            <Text selectable style={{ fontFamily: fonts.mono, fontSize: 11.5, lineHeight: 17, color: p.muted }}>
              {body}
            </Text>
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

function shortModelLabel(model?: string): string {
  const raw = (model ?? "").trim();
  if (!raw) return "";
  const base = raw.includes("/") ? raw.slice(raw.lastIndexOf("/") + 1) : raw;
  return base.replace(/-\d{8}$/, "");
}

function toParsedFileTarget(rawPath: string): ParsedFileTarget {
  const clean = rawPath.trim().replace(/^["'`<]+|["'`>]+$/g, "");
  const parsed = parseClickableFileTarget(clean);
  if (parsed) return parsed;
  const cut = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  return {
    path: clean,
    displayName: cut >= 0 ? clean.slice(cut + 1) || clean : clean,
    dirPath: cut > 0 ? clean.slice(0, cut) : cut === 0 ? "/" : "",
    isAbsolute: clean.startsWith("/") || clean.startsWith("~/") || /^[A-Za-z]:[\\/]/.test(clean),
  };
}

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
  galleryPaths,
}: {
  path: string;
  size?: number;
  galleryPaths?: readonly string[];
}) {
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
        width: size,
        height: size,
        borderRadius: radius.sm,
        overflow: "hidden",
        borderWidth: 1,
        borderColor: p.divider,
        backgroundColor: p.surface2,
        opacity: pressed ? 0.8 : 1,
        alignItems: "center",
        justifyContent: "center",
      })}
    >
      {uri ? (
        <Image source={{ uri }} style={{ width: size, height: size }} resizeMode="cover" />
      ) : (
        <MaterialCommunityIcons name="image-outline" size={20} color={p.faint} />
      )}
    </Pressable>
  );
});

/** Compact 1-line collapsible TodoWrite progress bar (default collapsed so chat stays scannable; expands smoothly on tap). */
const MobileTodoChecklistCard = memo(function MobileTodoChecklistCard({ items }: { items: MobileParsedTodoEntry[] }) {
  const p = usePalette();
  const [expanded, setExpanded] = useState(false);
  if (!items.length) return null;
  const doneCount = items.filter((i) => i.done).length;
  const allDone = doneCount === items.length;
  const progressPct = Math.round((doneCount / items.length) * 100);
  const activeEntry = items.find((i) => i.active) ?? items.find((i) => !i.done) ?? null;
  const summaryText = allDone ? "全部已完成" : (activeEntry?.text ?? "");
  const visibleItems = items.slice(0, 12);
  return (
    <View
      style={{
        alignSelf: "stretch",
        marginTop: 3,
        marginBottom: 4,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: expanded ? p.divider : "transparent",
        backgroundColor: expanded ? p.surface2 : "transparent",
        overflow: "hidden",
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        accessibilityLabel={`任务清单，已完成 ${doneCount}/${items.length}，${expanded ? "点按收起" : "点按展开"}`}
        onPress={() => setExpanded((v) => !v)}
        style={({ pressed }) => ({
          flexDirection: "row",
          alignItems: "center",
          gap: 7,
          paddingHorizontal: expanded ? 10 : 4,
          paddingVertical: expanded ? 8 : 5,
          borderRadius: 10,
          backgroundColor: pressed ? p.surface2 : expanded ? p.surface2 : "transparent",
        })}
      >
        <View
          style={{
            width: 22,
            height: 22,
            borderRadius: 7,
            backgroundColor: allDone ? p.mintContainer : p.surface2,
            alignItems: "center",
            justifyContent: "center",
            flexShrink: 0,
          }}
        >
          <MaterialCommunityIcons
            name={allDone ? "check" : "format-list-checks"}
            size={13}
            color={allDone ? p.mint : p.accentText}
          />
        </View>
        <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12.5, color: p.ink, flexShrink: 0 }}>
          任务 {doneCount}/{items.length}
        </Text>
        {summaryText ? (
          <Text
            numberOfLines={1}
            style={{
              flex: 1,
              minWidth: 0,
              fontFamily: fonts.body,
              fontSize: 12,
              color: allDone ? p.mint : p.muted,
            }}
          >
            {summaryText}
          </Text>
        ) : (
          <View style={{ flex: 1 }} />
        )}
        <MaterialCommunityIcons
          name={expanded ? "chevron-down" : "chevron-right"}
          size={14}
          color={p.faint}
        />
      </Pressable>

      {expanded ? (
        <View style={{ paddingHorizontal: 8, paddingBottom: 7, paddingTop: 2, gap: 4 }}>
          <View style={{ height: 3, borderRadius: 999, backgroundColor: p.divider, overflow: "hidden", marginHorizontal: 4 }}>
            <View
              style={{
                height: "100%",
                width: `${progressPct}%`,
                borderRadius: 999,
                backgroundColor: allDone ? p.mint : p.accentText,
                opacity: 0.72,
              }}
            />
          </View>
          <View style={{ gap: 2 }}>
            {visibleItems.map((item, idx) => (
              <View
                key={`${idx}-${item.text.slice(0, 20)}`}
                style={{
                  flexDirection: "row",
                  alignItems: "flex-start",
                  gap: 8,
                  paddingHorizontal: 8,
                  paddingVertical: 5,
                  borderRadius: 7,
                  borderLeftWidth: item.active ? 2.5 : 0,
                  borderLeftColor: item.active ? p.accentText : "transparent",
                  backgroundColor: item.active ? p.surface : "transparent",
                }}
              >
                <View
                  style={{
                    width: 14,
                    height: 17,
                    alignItems: "center",
                    justifyContent: "center",
                    flexShrink: 0,
                  }}
                >
                  {item.done ? (
                    <MaterialCommunityIcons name="check" size={13} color={p.mint} />
                  ) : item.active ? (
                    <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: p.accentText }} />
                  ) : (
                    <View style={{ width: 5, height: 5, borderRadius: 2.5, backgroundColor: p.faint, opacity: 0.45 }} />
                  )}
                </View>
                <Text
                  style={{
                    flex: 1,
                    minWidth: 0,
                    fontSize: 12,
                    lineHeight: 17,
                    color: item.active ? p.ink : item.done ? p.faint : p.muted,
                    fontFamily: item.active ? fonts.bodySemi : fonts.body,
                  }}
                >
                  {item.text}
                </Text>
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

/** `send`: sent from this phone and not in the conversation yet; its state shows under the bubble. */
const UserBubble = memo(function UserBubble({
  rowId,
  text,
  injected,
  ts,
  send,
  agentKey,
  pictures,
  badge,
}: {
  rowId?: string;
  text: string;
  injected?: string;
  ts?: number;
  send?: PendingSend;
  agentKey?: string;
  pictures?: string[];
  badge?: string;
}) {
  const p = usePalette();
  const scale = useSettings((s) => s.textScale);
  const subs = useContext(SubCtx);
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Picture/video paths sent with a message (and Claude Code's [Image #n] marks) fold cleanly.
  const shown = useMemo(() => splitPictures(text), [text]);
  const classified = useMemo(() => classifyMobileAttachmentLines(shown.lines), [shown.lines]);
  const nonVideoLines = useMemo(() => [...classified.images, ...classified.others], [classified.images, classified.others]);
  const textLines = useMemo(() => (shown.text ? shown.text.split("\n") : []), [shown.text]);
  const isLong = shown.text.length > USER_LONG_CHARS || textLines.length > USER_LONG_LINES;
  const displayText = useMemo(() => {
    if (!isLong || expanded) return shown.text;
    const clippedByLines = textLines.length > USER_LONG_LINES ? textLines.slice(0, USER_LONG_LINES).join("\n") : shown.text;
    return clippedByLines.length > USER_LONG_CHARS ? `${clippedByLines.slice(0, USER_LONG_CHARS)}…` : `${clippedByLines}…`;
  }, [expanded, isLong, shown.text, textLines]);

  const handleCopy = useCallback(() => {
    const payload = shown.text || text;
    if (!payload) return;
    void Clipboard.setStringAsync(payload);
    Haptics.selectionAsync().catch(() => {});
    setCopied(true);
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => setCopied(false), 1500);
  }, [shown.text, text]);

  const remoteImagePaths = useMemo(() => {
    if (pictures?.length || !classified.images.length) return [];
    return classified.images.filter((l) => /^(?:\/|~\/|[A-Za-z]:[\\/])/.test(l.trim())).slice(0, 6);
  }, [classified.images, pictures?.length]);

  return (
    <View style={{ alignItems: "flex-end", paddingLeft: 48, gap: space.xs }}>
      {shown.text ? (
        <View style={{ backgroundColor: p.bubble, borderRadius: radius.card, borderBottomRightRadius: radius.xs, paddingHorizontal: space.lg, paddingVertical: space.md, gap: isLong ? 6 : 0 }}>
          <Text selectable style={{ color: p.ink, fontSize: 15.5 * scale, lineHeight: 15.5 * scale * 1.5 }}>
            {displayText}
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
      {classified.videos.length > 0 || classified.audios.length > 0 ? (
        <View style={{ alignItems: "flex-end", gap: space.xs, maxWidth: "100%" }}>
          {classified.videos.map((v) => (
            <Pressable
              key={`video:${v.path}`}
              accessibilityRole="button"
              accessibilityLabel={`预览视频 ${v.name}`}
              onPress={() => subs?.onOpenFile?.(toParsedFileTarget(v.path))}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: space.sm,
                maxWidth: "100%",
                paddingVertical: space.sm,
                paddingHorizontal: space.md,
                borderRadius: radius.card,
                backgroundColor: pressed ? p.surface3 : p.surface2,
                borderWidth: 1,
                borderColor: p.divider,
              })}
            >
              <View
                style={{
                  width: 38,
                  height: 38,
                  borderRadius: radius.sm,
                  backgroundColor: p.accentContainer,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <MaterialCommunityIcons name="play-circle-outline" size={22} color={p.accentText} />
              </View>
              <View style={{ flexShrink: 1, minWidth: 0, gap: 2 }}>
                <Text numberOfLines={1} style={{ color: p.ink, fontFamily: fonts.bodySemi, fontSize: 13.5 }}>
                  {v.name}
                </Text>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                  <MaterialCommunityIcons name="video-outline" size={12} color={p.accentText} />
                  <Text style={{ color: p.accentText, fontFamily: fonts.monoBold, fontSize: 11 }}>
                    {v.ext}
                  </Text>
                  <Text style={{ color: p.muted, fontSize: 11 }}>点按预览视频</Text>
                </View>
              </View>
            </Pressable>
          ))}
          {classified.audios.map((a) => (
            <Pressable
              key={`audio:${a.path}`}
              accessibilityRole="button"
              accessibilityLabel={`播放音频 ${a.name}`}
              onPress={() => subs?.onOpenFile?.(toParsedFileTarget(a.path))}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: space.sm,
                maxWidth: "100%",
                paddingVertical: space.sm,
                paddingHorizontal: space.md,
                borderRadius: radius.card,
                backgroundColor: pressed ? p.surface3 : p.surface2,
                borderWidth: 1,
                borderColor: p.divider,
              })}
            >
              <View
                style={{
                  width: 38,
                  height: 38,
                  borderRadius: radius.sm,
                  backgroundColor: p.accentContainer,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <MaterialCommunityIcons name="music-note-outline" size={22} color={p.accentText} />
              </View>
              <View style={{ flexShrink: 1, minWidth: 0, gap: 2 }}>
                <Text numberOfLines={1} style={{ color: p.ink, fontFamily: fonts.bodySemi, fontSize: 13.5 }}>
                  {a.name}
                </Text>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                  <MaterialCommunityIcons name="waveform" size={12} color={p.accentText} />
                  <Text style={{ color: p.accentText, fontFamily: fonts.monoBold, fontSize: 11 }}>
                    {a.ext}
                  </Text>
                  <Text style={{ color: p.muted, fontSize: 11 }}>点按播放音频</Text>
                </View>
              </View>
            </Pressable>
          ))}
        </View>
      ) : null}
      {pictures?.length ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", gap: space.xs }}>
          {pictures.map((uri, i) => (
            <Pressable
              key={i}
              accessibilityRole="button"
              accessibilityLabel={`预览发送的第 ${i + 1} 张图片`}
              onPress={() =>
                subs?.onOpenLightbox?.(
                  pictures.map((u, idx) => ({
                    id: `sent-pic-${idx}`,
                    name: `图片 ${idx + 1}`,
                    uri: u,
                  })),
                  i,
                )
              }
              style={({ pressed }) => ({ opacity: pressed ? 0.8 : 1 })}
            >
              <Image
                source={{ uri }}
                accessibilityLabel={`发送的第 ${i + 1} 张图片`}
                style={{ width: 68, height: 68, borderRadius: radius.sm, backgroundColor: p.surface2 }}
              />
            </Pressable>
          ))}
        </View>
      ) : remoteImagePaths.length > 0 && subs?.deviceId && subs?.agentKey ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", gap: space.xs }}>
          {remoteImagePaths.map((imgPath) => (
            <MobileInlineImageThumb key={imgPath} path={imgPath} size={68} galleryPaths={remoteImagePaths} />
          ))}
        </View>
      ) : nonVideoLines.length > 0 ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", gap: 6, maxWidth: "100%" }}>
          {nonVideoLines.slice(0, 6).map((line, idx) => {
            const name = line.split(/[\\/]/).filter(Boolean).pop() || line;
            const clickable = Boolean(subs?.onOpenFile && /^(?:\/|~\/|[A-Za-z]:[\\/])/.test(line.trim()));
            return (
              <Pressable
                key={`${idx}-${line.slice(0, 24)}`}
                disabled={!clickable}
                onPress={() => clickable && subs?.onOpenFile?.(toParsedFileTarget(line))}
                style={({ pressed }) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 4,
                  maxWidth: "100%",
                  paddingHorizontal: 9,
                  paddingVertical: 4,
                  borderRadius: radius.pill,
                  backgroundColor: pressed ? p.surface3 : p.surface2,
                  borderWidth: 1,
                  borderColor: p.divider,
                })}
              >
                <MaterialCommunityIcons name="paperclip" size={12} color={p.accentText} />
                <Text numberOfLines={1} style={{ flexShrink: 1, color: p.muted, fontSize: 11.5, fontFamily: fonts.bodySemi }}>
                  {name}
                </Text>
              </Pressable>
            );
          })}
        </View>
      ) : shown.count > 0 && classified.videos.length === 0 ? (
        <FoldChip
          label={`附件 ×${shown.count}`}
          icon="paperclip"
          body={shown.lines.join("\n")}
          align="flex-end"
          a11y={`这条消息带了 ${shown.count} 个附件`}
        />
      ) : null}
      {injected ? <FoldChip label="附加内容" icon="paperclip" body={injected} align="flex-end" a11y="这条消息的附加内容" /> : null}
      {send && agentKey ? (
        <SendMark send={send} agentKey={agentKey} time={clock(send.ts)} />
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
            <MaterialCommunityIcons name={copied ? "check" : "content-copy"} size={11.5} color={copied ? p.accentText : p.faint} />
            <Text style={{ color: copied ? p.accentText : p.faint, fontSize: 11 }}>{copied ? "已复制" : "复制"}</Text>
          </Pressable>
          <Text style={{ color: p.faint, fontSize: 11, fontFamily: fonts.mono }}>{clock(ts)}</Text>
        </View>
      ) : null}
    </View>
  );
});

/** Children of the session on screen, keyed by the parent tool_call that spawned them, plus card actions. */
const SubCtx = createContext<{
  byCall: Map<string, SubSession>;
  open: (s: SubSession) => void;
  agentKey?: string;
  deviceId?: string;
  onSwitchToTerminal?: () => void;
  onOpenFile?: (target: ParsedFileTarget, meta?: { siblingImages?: ParsedFileTarget[] }) => void;
  onOpenLightbox?: (items: MobileLightboxItem[], index: number) => void;
  onLinkPress?: (url: string) => boolean;
  onRewindToMessage?: (eventId: string) => void;
} | null>(null);

/** Subtle native-driven neutral indicator for live streaming thinking headers. */
const StreamingPulseDot = memo(function StreamingPulseDot() {
  const p = usePalette();
  const opacity = useRef(new Animated.Value(0.85)).current;
  useEffect(() => {
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(opacity, { toValue: 0.3, duration: 760, useNativeDriver: true }),
        Animated.timing(opacity, { toValue: 0.85, duration: 760, useNativeDriver: true }),
      ]),
    );
    loop.start();
    return () => loop.stop();
  }, [opacity]);
  return (
    <Animated.View
      style={{
        width: 4,
        height: 4,
        borderRadius: 999,
        backgroundColor: p.faint,
        opacity,
      }}
    />
  );
});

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

/** Isolated uncapped-Hz leaf for streaming assistant replies with memoized stable Markdown prefix. */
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
    streamKey,
  });
  const splitCacheRef = useRef<{ text: string; splitIndex: number; stable: string; tail: string }>({
    text: "",
    splitIndex: 0,
    stable: "",
    tail: "",
  });

  const split = useMemo(() => {
    const prev = splitCacheRef.current;
    if (prev.text === displayedText) return prev;
    let next: { splitIndex: number; stable: string; tail: string };
    if (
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
    const cached = { text: displayedText, ...next };
    splitCacheRef.current = cached;
    return cached;
  }, [displayedText]);

  const stableMd = useMemo(() => (split.stable ? fixCjkEmphasis(split.stable) : ""), [split.stable]);
  const tailMd = useMemo(() => fixCjkEmphasis(split.tail), [split.tail]);
  const showCaret = explicitPartial || (streaming && isAnimating);

  return (
    <View
      accessibilityLiveRegion={showCaret ? "polite" : "none"}
      style={{ alignSelf: "stretch", paddingHorizontal: 2, paddingVertical: space.xxs }}
    >
      {stableMd ? <Md style={styles} onLinkPress={onLinkPress}>{stableMd}</Md> : null}
      <Md style={styles} onLinkPress={onLinkPress}>{tailMd}</Md>
    </View>
  );
});

/** The agent's reply, always in full on the canvas surface with a footer, copy action, model and image previews. */
const AssistantBlock = memo(function AssistantBlock({
  text,
  ts,
  model,
  streaming,
  liveTail,
  freshLive,
  streamKey,
}: {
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
  const [selectOpen, setSelectOpen] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const explicitPartial = Boolean(streaming);
  const activeStreaming = explicitPartial || Boolean(liveTail);
  const useLiveStream = Boolean(freshLive) || activeStreaming;
  const md = useMemo(() => (useLiveStream ? "" : fixCjkEmphasis(text)), [text, useLiveStream]);
  const modelShort = useMemo(() => shortModelLabel(model), [model]);
  const inlineImages = useMemo(
    () => (!activeStreaming && subs?.deviceId && subs?.agentKey ? extractImagePathsFromText(text) : []),
    [activeStreaming, subs?.agentKey, subs?.deviceId, text],
  );
  const handleCopy = useCallback(() => {
    if (!text) return;
    void Clipboard.setStringAsync(text);
    Haptics.selectionAsync().catch(() => {});
    setCopied(true);
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => setCopied(false), 1500);
  }, [text]);

  return (
    <View style={{ alignItems: "flex-start", gap: 5 }}>
      {useLiveStream ? (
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
      {inlineImages.length > 0 ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs, paddingLeft: 2 }}>
          {inlineImages.map((imgPath) => (
            <MobileInlineImageThumb key={imgPath} path={imgPath} size={84} galleryPaths={inlineImages} />
          ))}
        </View>
      ) : null}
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
            <MaterialCommunityIcons name={copied ? "check" : "content-copy"} size={11.5} color={copied ? p.accentText : p.faint} />
            <Text style={{ color: copied ? p.accentText : p.faint, fontSize: 11 }}>{copied ? "已复制" : "复制"}</Text>
          </Pressable>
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
    streamKey,
  });
  const normalizedText = useMemo(() => normalizeReasoningText(displayedText), [displayedText]);
  const splitCacheRef = useRef<{ text: string; splitIndex: number; stable: string; tail: string }>({
    text: "",
    splitIndex: 0,
    stable: "",
    tail: "",
  });
  const showCaret = streaming || isAnimating;
  const split = useMemo(() => {
    if (!showCaret) return null;
    const prev = splitCacheRef.current;
    if (prev.text === normalizedText) return prev;
    let next: { splitIndex: number; stable: string; tail: string };
    if (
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
    const cached = { text: normalizedText, ...next };
    splitCacheRef.current = cached;
    return cached;
  }, [normalizedText, showCaret]);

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
          <Md style={thinkingStyles} onLinkPress={subs?.onLinkPress}>{split.tail}</Md>
        </>
      ) : (
        <Md style={thinkingStyles} onLinkPress={subs?.onLinkPress}>{normalizedText}</Md>
      )}
    </View>
  );
});

const ThinkingPill = memo(function ThinkingPill({
  text,
  defaultOpen,
  streaming,
  freshLive,
  streamKey,
}: {
  text: string;
  defaultOpen?: boolean;
  streaming?: boolean;
  freshLive?: boolean;
  streamKey?: string;
}) {
  const p = usePalette();
  const isStreaming = Boolean(streaming);
  const [toggleState, setToggleState] = useState<CollapsibleToggleState>(() => ({
    open: Boolean(defaultOpen),
    userToggled: false,
  }));
  const userToggledRef = useRef(false);
  const initialOpenRef = useRef(toggleState.open);
  useEffect(() => {
    if (userToggledRef.current) return;
    setToggleState((prev) => syncCollapsibleDefaultOpen(prev, Boolean(defaultOpen)));
  }, [defaultOpen]);
  const handleToggle = useCallback(() => {
    userToggledRef.current = true;
    setToggleState((prev) => toggleCollapsibleOpen(prev));
  }, []);
  const open = toggleState.open;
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
        {isStreaming ? <StreamingPulseDot /> : null}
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

function ToolSection({ title, body, error }: { title: string; body: string; error?: boolean }) {
  const p = usePalette();
  const [full, setFull] = useState(false);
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
  const failed = result?.is_error;
  const pending = !result && !orphaned;
  const meta = friendlyToolMeta(c.name, p);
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
  const summary = questionAnswerSummary ? `已选：${questionAnswerSummary}` : toolSummary(c.input);
  const input = useMemo(() => (open ? prettyMaybeJson(c.input) : ""), [open, c.input]);
  const output = useMemo(() => (open ? prettyMaybeJson(result?.output ?? "") : ""), [open, result?.output]);
  const state = failed ? "失败" : pending ? "进行中" : orphaned ? "已结束" : "完成";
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
              width: 22,
              height: 22,
              borderRadius: 7,
              backgroundColor: failed ? p.errorContainer : meta.bg,
              alignItems: "center",
              justifyContent: "center",
              flexShrink: 0,
            }}
          >
            <MaterialCommunityIcons name={meta.icon} size={13} color={failed ? p.error : meta.fg} />
          </View>
          <Text style={{ fontFamily: fonts.bodySemi, color: failed ? p.error : p.ink, fontSize: 12.5, flexShrink: 0 }}>
            {meta.label}
          </Text>
          <Text numberOfLines={1} style={{ flex: 1, fontFamily: fonts.mono, fontSize: 11.5, color: p.faint }}>
            {summary}
          </Text>
          {pending ? (
            <PocketSpinner size={12} />
          ) : failed ? (
            <MaterialCommunityIcons name="alert-circle" size={14} color={p.error} />
          ) : orphaned ? (
            <MaterialCommunityIcons name="minus-circle-outline" size={14} color={p.faint} />
          ) : (
            <CuteIcon
              name="done"
              size={13}
              color={statusColors("working", p).fg}
              fill={p.dark ? "transparent" : statusColors("working", p).bg}
              strokeWidth={2.4}
            />
          )}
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
      {todoItems.length > 0 ? <MobileTodoChecklistCard items={todoItems} /> : null}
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
          {input ? <ToolSection title="输入" body={input} /> : null}
          {result ? (
            <ToolSection title={failed ? "输出（出错）" : "输出"} body={output || "（没有输出）"} error={failed} />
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
  const [toggleState, setToggleState] = useState<CollapsibleToggleState>(() => ({
    open: Boolean(defaultOpen && !hasFollowingAssistant),
    userToggled: false,
  }));
  const [showAllSteps, setShowAllSteps] = useState(false);
  const userToggledRef = useRef(false);
  const autoOpenTarget = Boolean(defaultOpen && !hasFollowingAssistant);
  useEffect(() => {
    if (userToggledRef.current) return;
    setToggleState((prev) => syncCollapsibleDefaultOpen(prev, autoOpenTarget));
  }, [autoOpenTarget]);
  const open = toggleState.open;
  const subs = useContext(SubCtx);
  const failed = tools.filter((t) => t.result?.is_error).length;
  const running = tools.filter((t) => !t.result && !t.orphaned);
  const isThinkingLive = Boolean(streamingThinking && running.length === 0);
  const activeGroup = running.length > 0 || isThinkingLive;
  const names = useMemo(() => {
    if (categorySummary) return categorySummary;
    const counts = new Map<string, number>();
    for (const t of tools) {
      const lbl = friendlyToolMeta(t.call.name, p).label;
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
  const currentMeta = current ? friendlyToolMeta(current.call.name, p) : null;
  const currentSummary = current ? toolSummary(current.call.input) : "";
  const totalEntryCount = entries?.length ?? tools.length;
  const hiddenEntryCount = !showAllSteps && totalEntryCount > STEP_WINDOW ? totalEntryCount - STEP_WINDOW : 0;
  const visibleEntries = entries ? (hiddenEntryCount > 0 ? entries.slice(-STEP_WINDOW) : entries) : undefined;
  const visibleTools = hiddenEntryCount > 0 ? tools.slice(-STEP_WINDOW) : tools;
  return (
    <View style={{ alignSelf: "stretch", paddingRight: 14 }}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        accessibilityLabel={`${tools.length ? `用了 ${tools.length} 个工具` : `思考与记录（${entries?.length ?? thoughts?.length ?? 0}）`}${failed ? `，${failed} 个失败` : ""}${activeGroup ? "，还在运行" : ""}，${open ? "点按收起" : "点按展开"}`}
        onPress={() => {
          userToggledRef.current = true;
          setToggleState((prev) => toggleCollapsibleOpen(prev));
        }}
        style={({ pressed }) => ({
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
            width: 22,
            height: 22,
            borderRadius: 7,
            backgroundColor: failed ? p.errorContainer : activeGroup ? p.accentContainer : p.lavenderContainer,
            alignItems: "center",
            justifyContent: "center",
            flexShrink: 0,
          }}
        >
          {activeGroup ? (
            <PocketSpinner size={12} color={p.primary} />
          ) : (
            <MaterialCommunityIcons
              name={failed ? "alert-circle-outline" : "wrench-outline"}
              size={13}
              color={failed ? p.error : p.dusk}
            />
          )}
        </View>
        <Text style={{ fontFamily: fonts.bodySemi, color: failed ? p.error : isThinkingLive ? p.accentText : p.ink, fontSize: 12.5, flexShrink: 0 }}>
          {running.length
            ? `执行中 · ${tools.length} 步`
            : isThinkingLive
              ? tools.length
                ? `思考中… · ${tools.length} 步`
                : "思考中…"
              : tools.length
                ? `${tools.length} 个步骤`
                : `思考与分析（${thoughts?.length ?? 0}）`}
        </Text>
        <Text numberOfLines={1} style={{ flex: 1, fontSize: 12, color: p.faint }}>
          {names}
        </Text>
        {failed ? <Text style={{ color: p.error, fontFamily: fonts.bodyBold, fontSize: 11.5 }}>{failed} 失败</Text> : null}
        <MaterialCommunityIcons name={open ? "chevron-down" : "chevron-right"} size={14} color={p.faint} />
      </Pressable>
      {!open && current && currentMeta ? (
        <Text numberOfLines={1} style={{ paddingLeft: 33, paddingBottom: 3, fontFamily: fonts.mono, fontSize: 11.5, color: p.muted }}>
          {currentMeta.label}{currentSummary ? ` · ${currentSummary}` : ""}
        </Text>
      ) : !open && activeGroup && thoughtText ? (
        <Text numberOfLines={1} style={{ paddingLeft: 33, paddingBottom: 3, fontSize: 11.5, color: p.muted }}>
          {thoughtText}
        </Text>
      ) : null}
      {latestTodoItems.length > 0 ? <MobileTodoChecklistCard items={latestTodoItems} /> : null}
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
                  text={entry.text}
                  streaming={entry.streaming}
                  freshLive={entry.freshLive}
                  streamKey={entry.streamKey ?? entry.id}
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
                <ThinkingPill key={`th-${i}`} text={t} streaming={isThinkingLive && i === thoughts.length - 1} />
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
  const c = statusColors(s.status === "working" ? "working" : "idle", p);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`查看子 agent 对话，${SUB_STATUS[s.status]}`}
      onPress={onPress}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: space.sm,
        minHeight: 44,
        marginHorizontal: space.sm,
        marginBottom: space.sm,
        paddingHorizontal: space.md,
        borderRadius: radius.sm,
        backgroundColor: pressed ? p.surface3 : p.lavenderContainer,
      })}
    >
      <MaterialCommunityIcons name="robot-outline" size={16} color={p.ink} />
      <Text style={{ flex: 1, color: p.ink, fontFamily: fonts.bodyBold, fontSize: 13.5 }}>查看子 agent 对话</Text>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 4, backgroundColor: c.bg, borderRadius: radius.pill, paddingHorizontal: 8, paddingVertical: 2 }}>
        <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: c.fg }} />
        <Text style={{ color: c.fg, fontFamily: fonts.bodyBold, fontSize: 11.5 }}>{SUB_STATUS[s.status]}</Text>
      </View>
      <MaterialCommunityIcons name="chevron-right" size={18} color={p.muted} />
    </Pressable>
  );
}

const ModelSwitchBanner = memo(function ModelSwitchBanner({ label, ts }: { label: string; ts: number }) {
  const p = usePalette();
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingVertical: 2 }}>
      <View style={{ flex: 1, height: 1, backgroundColor: p.divider }} />
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 5,
          maxWidth: "82%",
          backgroundColor: p.surface2,
          borderWidth: 1,
          borderColor: p.divider,
          borderRadius: radius.pill,
          paddingHorizontal: 10,
          paddingVertical: 3,
        }}
      >
        <ModelBrandIcon model={label} size={13} color={p.muted} />
        <Text numberOfLines={1} style={{ flexShrink: 1, color: p.ink, fontSize: 11.5, fontFamily: fonts.bodyBold }}>
          {label}
        </Text>
        <Text style={{ color: p.faint, fontSize: 11, fontFamily: fonts.mono }}>{clock(ts)}</Text>
      </View>
      <View style={{ flex: 1, height: 1, backgroundColor: p.divider }} />
    </View>
  );
});

const CompactNoticeDivider = memo(function CompactNoticeDivider({ summary, ts }: { summary: string; ts: number }) {
  const p = usePalette();
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingVertical: 2 }}>
      <View style={{ flex: 1, height: 1, backgroundColor: p.divider }} />
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 5,
          maxWidth: "82%",
          backgroundColor: p.surface2,
          borderWidth: 1,
          borderColor: p.divider,
          borderRadius: radius.pill,
          paddingHorizontal: 10,
          paddingVertical: 3,
        }}
      >
        <MaterialCommunityIcons name="arrow-collapse-vertical" size={13} color={p.accentText} />
        <Text numberOfLines={1} style={{ flexShrink: 1, color: p.muted, fontSize: 11.5, fontFamily: fonts.bodySemi }}>
          {summary || "上下文已压缩"}
        </Text>
        {ts > 0 ? <Text style={{ color: p.faint, fontSize: 11, fontFamily: fonts.mono }}>{clock(ts)}</Text> : null}
      </View>
      <View style={{ flex: 1, height: 1, backgroundColor: p.divider }} />
    </View>
  );
});

const SessionClearedDivider = memo(function SessionClearedDivider({ label, ts }: { label: string; ts: number }) {
  const p = usePalette();
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingVertical: 2 }}>
      <View style={{ flex: 1, height: 1, backgroundColor: p.divider }} />
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 5,
          maxWidth: "82%",
          backgroundColor: p.accentContainer,
          borderWidth: 1,
          borderColor: p.divider,
          borderRadius: radius.pill,
          paddingHorizontal: 10,
          paddingVertical: 3,
        }}
      >
        <MaterialCommunityIcons name="eraser" size={13} color={p.accentText} />
        <Text numberOfLines={1} style={{ flexShrink: 1, color: p.accentText, fontSize: 11.5, fontFamily: fonts.bodyBold }}>
          {label || "已开启新对话"}
        </Text>
        {ts > 0 ? <Text style={{ color: p.faint, fontSize: 11, fontFamily: fonts.mono }}>{clock(ts)}</Text> : null}
      </View>
      <View style={{ flex: 1, height: 1, backgroundColor: p.divider }} />
    </View>
  );
});

/**
 * The strip under the newest message: the working badge or the reply dots, then the space above the
 * composer. It is the list's first row (the list is inverted) rather than its header, so when it
 * changes the rows are laid out again like for any other row, and a reader's place is kept across it.
 */
type EndRow = {
  type: "end";
  id: string;
  working: boolean;
  since?: number;
  awaiting: boolean;
  inset: number;
  anchorSpacerHeight?: number;
  onIndicatorLayout?: (e: LayoutChangeEvent) => void;
  onStop?: () => void;
  stopping?: boolean;
};
type ListRow = Row | EndRow;
const END_ID = "\u0000end";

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

const MobileCommandCard = memo(function MobileCommandCard({
  row,
}: {
  row: Extract<Row, { type: "command_result" }>;
}) {
  const p = usePalette();
  const ctx = useContext(SubCtx);
  const [expanded, setExpanded] = useState(false);
  const lines = useMemo(() => (row.text ? row.text.split("\n") : []), [row.text]);
  const collapsible = lines.length > 14;
  const shownText = collapsible && !expanded ? lines.slice(0, 14).join("\n") : row.text;
  const interactive = row.panelState === "interactive_open";

  return (
    <View
      style={{
        borderRadius: radius.card,
        borderWidth: 1,
        borderColor: row.isError ? p.error : interactive ? p.accentText : p.divider,
        backgroundColor: p.surface2,
        padding: space.md,
        gap: space.sm,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
        <MaterialCommunityIcons
          name={row.isError ? "alert-circle-outline" : "console"}
          size={14}
          color={row.isError ? p.error : p.accentText}
        />
        <Text numberOfLines={1} style={{ flex: 1, fontFamily: fonts.monoBold, fontSize: 12, color: row.isError ? p.error : p.ink }}>
          {row.command}
        </Text>
        {row.ts > 0 ? <Text style={{ color: p.faint, fontSize: 11 }}>{clock(row.ts)}</Text> : null}
        {row.captureId && ctx?.agentKey ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="关闭输出卡片"
            onPress={() => useCapturedCommands.getState().dismiss(ctx.agentKey!, row.captureId!)}
            style={{ padding: 2 }}
          >
            <MaterialCommunityIcons name="close" size={14} color={p.muted} />
          </Pressable>
        ) : null}
      </View>
      {shownText ? (
        <View style={{ borderRadius: radius.sm, backgroundColor: p.surface, padding: space.sm, borderWidth: 1, borderColor: p.divider }}>
          <Text selectable style={{ fontFamily: fonts.mono, fontSize: 12, lineHeight: 17, color: p.ink }}>
            {shownText}
          </Text>
        </View>
      ) : null}
      {collapsible || interactive ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm, alignItems: "center" }}>
          {collapsible ? (
            <Pressable onPress={() => setExpanded((v) => !v)}>
              <Text style={{ color: p.accentText, fontSize: 12, fontWeight: "600" }}>
                {expanded ? "收起输出" : `展开全部（${lines.length} 行）`}
              </Text>
            </Pressable>
          ) : null}
          {interactive && ctx?.onSwitchToTerminal ? (
            <PocketButton size="sm" variant="primary" onPress={ctx.onSwitchToTerminal}>
              切到终端继续操作
            </PocketButton>
          ) : null}
          {interactive && ctx?.agentKey && ctx?.deviceId ? (
            <PocketButton
              size="sm"
              variant="ghost"
              onPress={() => {
                void call(ctx.deviceId!, "terminal.keys", { agent: ctx.agentKey!, keys: ["esc"] }).catch(() => {});
                if (row.captureId) useCapturedCommands.getState().markPanelClosed(ctx.agentKey!, row.captureId);
              }}
            >
              关闭面板 (Esc)
            </PocketButton>
          ) : null}
        </View>
      ) : null}
    </View>
  );
});

const renderRow: ListRenderItem<ListRow> = ({ item }) => {
  switch (item.type) {
    case "end":
      return (
        <View style={{ paddingBottom: item.inset }}>
          <View onLayout={item.onIndicatorLayout}>
            {item.working ? <WorkingBadge since={item.since} onStop={item.onStop} stopping={item.stopping} /> : item.awaiting ? <ReplyDots /> : null}
          </View>
          {item.anchorSpacerHeight && item.anchorSpacerHeight > 0 ? (
            <View pointerEvents="none" style={{ height: item.anchorSpacerHeight }} />
          ) : null}
        </View>
      );
    case "peer":
      return <PeerMessageRow key={`${item.session}:${item.id}`} row={item} />;
    case "user":
      // Row text stays as the transcript has it (send matching needs the paste boundaries); show it without paste tags.
      return <UserBubble rowId={item.eventId ?? item.id} text={unwrapPastedContent(item.text).text} injected={item.injected} ts={item.ts} pictures={item.pictures} />;
    case "pending":
      return <UserBubble text={item.text} pictures={item.pictures} send={item.send} agentKey={item.agentKey} />;
    case "terminal_queued":
      return <UserBubble text={item.text} badge="终端排队中 · 本轮结束后自动处理" />;
    case "tools":
      return (
        <ToolGroup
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
      return <FoldChip label={item.summary} icon="information-outline" body={item.text} a11y={`系统提醒：${item.summary}`} />;
  }
};


// ---------------------------------------------------------------------------
// Chat view
// ---------------------------------------------------------------------------

export function ChatView({
  agent,
  active,
  bottomInset,
  sub,
  childCount,
  trail = [],
  onSwitchToTerminal,
  onOpenFile,
  onRewindToMessage,
}: {
  agent: Agent;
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
}) {
  if (agent.isShell && !agent.sessionKey && !sub) {
    return <ShellChatView agent={agent} active={active} bottomInset={bottomInset} />;
  }
  return (
    <SessionChatView
      agent={agent}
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
}

function ShellChatView({ agent, active, bottomInset }: { agent: Agent; active: boolean; bottomInset: number }) {
  const p = usePalette();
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
          ) : (
            <ReplyDots />
          )}
        </View>
      ))}

      {unmatchedPending.map((item) => (
        <View key={item.id} style={{ gap: space.xs }}>
          <UserBubble text={item.text} send={item} agentKey={agent.key} />
          {item.state === "sent" ? <ReplyDots /> : null}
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
  agent,
  active,
  bottomInset,
  sub,
  childCount,
  trail = [],
  onSwitchToTerminal,
  onOpenFile,
  onRewindToMessage,
}: {
  agent: Agent;
  active: boolean;
  bottomInset: number;
  sub?: string;
  childCount?: number;
  trail?: Crumb[];
  onSwitchToTerminal?: () => void;
  onOpenFile?: (target: ParsedFileTarget, meta?: { siblingImages?: ParsedFileTarget[] }) => void;
  onRewindToMessage?: (eventId: string) => void;
}) {
  const p = usePalette();
  const qc = useQueryClient();
  const isDormantAgent = Boolean((agent as Agent & { dormant?: boolean }).dormant);
  const wakeSentForRef = useRef<string | null>(null);
  const exitedToShell = !isDormantAgent && Boolean((agent as Agent & { exitedToShell?: boolean }).exitedToShell);
  const sessionClearedAt = agent.sessionClearedAt;
  const program = (exitedToShell ? "shell" : agentProgram(agent)) ?? undefined;
  const initialSessionTrack = createInitialMobileSessionState({
    agentKey: agent.key,
    agentSessionKey: agent.sessionKey,
    program,
    exitedToShell,
    sub,
    sessionClearedAt,
  });
  const initialSwrEntry =
    !initialSessionTrack.sessionEnded && !initialSessionTrack.sessionCleared
      ? getCachedMobileSessionEvents(agent.key, sub, initialSessionTrack.sessionState.session)
      : null;
  const [older, setOlder] = useState<ConvEvent[]>([]);
  const [olderCursor, setOlderCursor] = useState<string | null | undefined>(() =>
    initialSwrEntry ? (initialSwrEntry.more ? initialSwrEntry.olderCursor : null) : undefined,
  );
  const failedOlderCursorRef = useRef<string | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [sessionEnded, setSessionEnded] = useState(() => initialSessionTrack.sessionEnded);
  const [sessionCleared, setSessionCleared] = useState(() => initialSessionTrack.sessionCleared);
  const [sessionState, setSessionState] = useState<MobileSessionState>(() => initialSessionTrack.sessionState);
  const transition = resolveMobileSessionTransition(
    sessionState,
    sessionEnded,
    { agentKey: agent.key, agentSessionKey: agent.sessionKey, program, exitedToShell, sub, sessionClearedAt },
    sessionCleared,
  );
  let session = transition.session;
  if (transition.stateChanged) setSessionState(transition.nextState);
  if (transition.endedChanged) setSessionEnded(transition.nextEnded);
  if (transition.clearedChanged) setSessionCleared(transition.nextCleared);
  const sessionClearedRef = useRef(transition.nextCleared);
  sessionClearedRef.current = transition.nextCleared;
  const [clearedNotice, setClearedNotice] = useState<MobileSessionResetNotice | null>(() =>
    !sub ? (getMobileSessionReset(agent.key) ?? null) : null,
  );
  const lastClearedAtRef = useRef<number | undefined>(initialSessionTrack.sessionState.clearedAt);
  const [streamState, setStreamState] = useState<"connecting" | "live" | "stale" | "error">("connecting");
  const [waitingForSession, setWaitingForSession] = useState(() => !sub && !agent.sessionKey);
  const linkOnline = useLive((s) => s.link === "online");
  const hostOnline = useLive((s) => s.devices[agent.deviceId]?.online !== false);
  useEffect(() => {
    if (!isDormantAgent) {
      wakeSentForRef.current = null;
      return;
    }
    if (!active || sub || !linkOnline || !hostOnline) return;
    if (wakeSentForRef.current === agent.key) return;
    wakeSentForRef.current = agent.key;
    void (call as (to: string, method: string, params: Record<string, unknown>) => Promise<unknown>)(
      agent.deviceId,
      "session.wake",
      { agent: agent.key, reason: "activate" },
    ).catch(() => {
      wakeSentForRef.current = null;
    });
  }, [active, agent.deviceId, agent.key, hostOnline, isDormantAgent, linkOnline, sub]);

  const [hydratedSwr, setHydratedSwr] = useState<{ fromSwr: boolean; count: number }>(() => ({
    fromSwr: Boolean(initialSwrEntry && initialSwrEntry.events.length > 0),
    count: initialSwrEntry?.events.length ?? 0,
  }));
  const canFetchSession = Boolean(sub || session || (!exitedToShell && !sessionCleared && !agent.isShell));
  const initialFetchPlan = resolveMobileInitialFetchPlan({
    hydratedFromSwr: hydratedSwr.fromSwr,
    cachedCount: hydratedSwr.count,
    sessionSwitched: false,
  });
  const q = useQuery({
    queryKey: ["session.events", agent.key, sub ?? null, session ?? null],
    queryFn: () => call(agent.deviceId, "session.events", { agent: agent.key, sub, limit: initialFetchPlan.initialLimit }),
    enabled: active && canFetchSession,
    refetchInterval: !active || !canFetchSession || (!linkOnline && streamState !== "live") ? false : streamState === "live" && !!session ? 30_000 : 3000,
  });
  const [liveEvents, setLiveEvents] = useState<ConvEvent[]>(() => initialSwrEntry?.events ?? []);
  const liveEventsRef = useRef<ConvEvent[]>(liveEvents);
  useEffect(() => {
    liveEventsRef.current = liveEvents;
  }, [liveEvents]);
  const qSync = resolveMobileQuerySessionSync({
    agentKey: agent.key,
    sub,
    session,
    hasSession: canFetchSession,
    shellExited: transition.shellExited,
    queryData: q.data,
  });
  const { resSessionKey, sessionSwitchedByPage, effectiveSession, effectivePageData, conv } = qSync;
  const [synced, setSynced] = useState<{ conv: string; page: typeof q.data }>({ conv, page: undefined });
  if (sessionSwitchedByPage || synced.conv !== conv || synced.page !== effectivePageData) {
    const fresh = sessionSwitchedByPage || synced.conv !== conv;
    if (sessionSwitchedByPage) {
      session = resSessionKey;
      setSessionState((prev) => ({
        agentKey: agent.key,
        propSession: prev.agentKey === agent.key ? prev.propSession : agent.sessionKey,
        session: resSessionKey,
        program: prev.program,
        ...(prev.clearedAt !== undefined ? { clearedAt: prev.clearedAt } : {}),
      }));
    }
    setSynced({ conv, page: effectivePageData });
    let swrHit = null;
    let next = liveEvents;
    if (fresh) {
      swrHit =
        !transition.shellExited && !sessionCleared
          ? getCachedMobileSessionEvents(agent.key, sub, effectiveSession)
          : null;
      setHydratedSwr({
        fromSwr: Boolean(swrHit && swrHit.events.length > 0),
        count: swrHit?.events.length ?? 0,
      });
      next = swrHit && swrHit.events.length > 0 ? swrHit.events : liveEvents.length ? [] : liveEvents;
      setOlder([]);
      setOlderCursor(swrHit ? (swrHit.more ? swrHit.olderCursor : null) : undefined);
      failedOlderCursorRef.current = null;
      setStreamState("connecting");
    }
    const page = qSync.pageEvents;
    if (page !== undefined) {
      const verdict = reconcileMobileSessionPage(next, page, {
        nextMore: effectivePageData?.more,
        forceReplace: fresh && !swrHit,
      });
      if (verdict.resetOlder) {
        setOlder([]);
        setOlderCursor(undefined);
        failedOlderCursorRef.current = null;
      }
      next = verdict.events;
    }
    if (next !== liveEvents) setLiveEvents(next);
  }
  const sessionGuardRef = useRef<{ agentKey: string; sub: string | null; session: string | null }>({
    agentKey: agent.key,
    sub: sub ?? null,
    session: effectiveSession ?? null,
  });
  sessionGuardRef.current = {
    agentKey: agent.key,
    sub: sub ?? null,
    session: effectiveSession ?? null,
  };
  useEffect(() => {
    setClearedNotice(!sub ? (getMobileSessionReset(agent.key) ?? null) : null);
    lastClearedAtRef.current = agent.sessionClearedAt;
  }, [agent.key, sub]);
  useEffect(() => {
    if (sub) return;
    if (typeof sessionClearedAt !== "number" || sessionClearedAt <= 0 || sessionClearedAt === lastClearedAtRef.current) {
      return;
    }
    lastClearedAtRef.current = sessionClearedAt;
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
      setHydratedSwr({ fromSwr: false, count: 0 });
      invalidateMobileSessionCache(agent.key);
      setLiveEvents([]);
      setOlder([]);
      setOlderCursor(undefined);
      setSessionEnded(false);
      setSessionCleared(true);
      setClearedNotice(notice);
      setAnchorId(null);
      stick.current = true;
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
      if (event?.kind === "session" && event.event) {
        lastLiveStreamEventAtRef.current = Date.now();
        const e = event.event as ConvEvent;
        if (!pageSettled) {
          buffered.push(e);
          if (hasPageDataRef.current) {
            flushBuffer();
          }
        } else {
          // M1: coalesce rapid streaming SSE frames into a 16ms frame batch.
          liveBatch.push(e);
          if (!liveFlushTimer) liveFlushTimer = setTimeout(flushLiveBatch, 16);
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
        triggerMobileSessionReset(agent.key, {
          command: event.command || "/clear",
          boundaryTs: bTs,
          notice: "已开启新对话",
          nextSessionKey: event.nextSessionKey ?? null,
        });
        setStreamState("live");
      } else if (event?.kind === "session_replace" && !sub) {
        clearTimeout(bufferTimer);
        clearTimeout(liveFlushTimer);
        bufferTimer = undefined;
        liveFlushTimer = undefined;
        buffered = [];
        liveBatch = [];
        const nextEvents = Array.isArray(event.events) ? mergeEvents([], event.events as ConvEvent[]) : [];
        const isClear = event.reason === "clear";
        const bTs = typeof event.boundaryTs === "number" && event.boundaryTs > 0 ? event.boundaryTs : (event.at || Date.now());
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
      if (state.code === "not_found" && !sub) {
        const nf = resolveMobileNotFoundAction({
          exitedToShell,
          isShell: Boolean(agent.isShell),
          hasLiveEvents: liveEventsRef.current.length > 0,
          hadActive: Boolean(session || liveEventsRef.current.length > 0),
          cleanCleared: sessionClearedRef.current && !exitedToShell,
        });
        waitingAfterState = nf.waitingForSession;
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
        clearTimeout(retry);
        retry = undefined;
        setSessionEnded(false);
        if (opened) void q.refetch();
        opened = true;
      } else if (!noSession) {
        // Dropped or refused: retry later, unless it is terminal (not_found until the session changes)
        // or the host is known offline (presence coming back re-runs this effect).
        const plan = planStreamRetry(state.code, {
          hostOnline: useLive.getState().devices[agent.deviceId]?.online !== false,
          failures: failures.current,
        });
        if (plan.retry) {
          failures.current += 1;
          retry ??= setTimeout(() => {
            setStreamState("connecting");
            setAttempt((n) => n + 1);
          }, plan.delayMs);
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
  const handleLinkPress = useCallback(
    (url: string): boolean => {
      const target = parseClickableFileTarget(url);
      if (target && onOpenFile) {
        onOpenFile(target);
        return false;
      }
      if (/^(?:https?|mailto|tel):/i.test(url.trim())) {
        void Linking.openURL(url).catch(() => {});
      }
      return false;
    },
    [onOpenFile],
  );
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
    <DocumentImage key={imageReadKey(imageDevice, imageAgent, imageRoot ?? "")}
      host={{ deviceId: imageDevice, key: imageAgent, cwd: imageRoot }} src={src} alt={alt}
      openFile={(file) => onOpenFile?.(file)} openImage={openMarkdownImage} />
  ), [imageDevice, imageAgent, imageRoot, onOpenFile, openMarkdownImage]);
  const byCall = useMemo(() => {
    const list = kids.data?.sessions;
    if (!list || list.length === 0) return EMPTY_SUB_CALL_MAP;
    const map = new Map<string, SubSession>();
    for (const s of list) if (s.parentCall) map.set(s.parentCall, s);
    return map.size > 0 ? map : EMPTY_SUB_CALL_MAP;
  }, [kids.data?.sessions]);
  const subCtx = useMemo(
    () => ({
      byCall,
      open: openSubCb,
      agentKey: agent.key,
      deviceId: agent.deviceId,
      onSwitchToTerminal,
      onOpenFile,
      onOpenLightbox: openLightboxCb,
      onLinkPress: handleLinkPress,
      onRewindToMessage,
    }),
    [byCall, agent.key, agent.deviceId, openSubCb, onSwitchToTerminal, onOpenFile, openLightboxCb, handleLinkPress, onRewindToMessage],
  );

  const events = useMemo(() => combineOlderAndLiveEvents(older, liveEvents), [older, liveEvents]);
  const eventsRef = useRef(events);
  eventsRef.current = events;
  useEffect(() => {
    if (!sub) {
      recordMobileSessionEvents(agent.key, events);
    }
    if (events.length > 0 && !sessionEnded && !sessionCleared && !transition.shellExited) {
      const resolvedCursor =
        olderCursor !== undefined
          ? olderCursor
          : q.data?.more
            ? q.data.nextBefore ?? events[0]?.pos ?? null
            : null;
      const hasMore = olderCursor === undefined ? Boolean(q.data?.more) : olderCursor !== null;
      setCachedMobileSessionEvents(agent.key, sub, effectiveSession ?? null, events, resolvedCursor, {
        more: hasMore,
      });
    }
  }, [
    agent.key,
    sub,
    effectiveSession,
    events,
    olderCursor,
    q.data?.more,
    q.data?.nextBefore,
    sessionEnded,
    sessionCleared,
    transition.shellExited,
  ]);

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
  const working = !sub && agent.status === "working";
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
  const [stopping, setStopping] = useState(false);
  const stopTurn = useCallback(() => {
    if (stopping) return;
    setStopping(true);
    void call(agent.deviceId, "terminal.interrupt", { agent: agent.key })
      .catch(() => undefined)
      .finally(() => setStopping(false));
  }, [agent.deviceId, agent.key, stopping]);

  const listRef = useRef<FlashListRef<ListRow>>(null);
  // Inverted list: offset 0 is the newest message. The offset lives in a ref and only crossing
  // an edge or overflow state re-renders, so scrolling stays smooth without per-frame React updates.
  const view = useRef({ y: 0, h: 0, content: 0 });
  const baseBottomInsetPx = space.md + bottomInset + MOBILE_CHAT_BOTTOM_CLEARANCE_PX;
  const baseBottomInsetPxRef = useRef(baseBottomInsetPx);
  baseBottomInsetPxRef.current = baseBottomInsetPx;
  const [viewportAnchor, setViewportAnchor] = useState<ChatViewportAnchorState>(() =>
    createChatViewportAnchorState({ baseBottomInsetPx }),
  );
  const viewportAnchorRef = useRef(viewportAnchor);
  viewportAnchorRef.current = viewportAnchor;
  const activeTurnEventIdRef = useRef<string | null>(null);
  const activeTurnBaselineUserIdsRef = useRef<ReadonlySet<string> | null>(null);
  const sendsEchoesRef = useRef(sends.echoes);
  sendsEchoesRef.current = sends.echoes;
  const foldedRef = useRef(folded);
  foldedRef.current = folded;
  const rowsRef = useRef(rows);
  rowsRef.current = rows;
  const endIndicatorHeightRef = useRef(0);
  const hasEndIndicator = working || Boolean(!working && sends.awaiting);
  const hasEndIndicatorRef = useRef(hasEndIndicator);
  hasEndIndicatorRef.current = hasEndIndicator;

  const syncActiveTurnHeight = useCallback(() => {
    const cur = viewportAnchorRef.current;
    if (!cur.activeTurnId || cur.userScrolledAway) return;
    const list = listRef.current;
    const listData = list?.props.data;
    if (!list || !listData || listData.length < 2) return;
    const endLayout = list.getLayout(0);
    if (!endLayout) return;
    const echoedCanonicalId = findEchoedCanonicalIdForPendingSend(
      sendsEchoesRef.current,
      cur.activeTurnId,
    );
    const resolved = resolveInvertedTurnAnchorRow({
      rows: listData,
      startIndex: 1,
      activeTurnId: cur.activeTurnId,
      resolvedCanonicalId: activeTurnEventIdRef.current,
      echoedCanonicalId,
      baselineUserIds: activeTurnBaselineUserIdsRef.current,
    });
    if (resolved.canonicalId) {
      activeTurnEventIdRef.current = resolved.canonicalId;
    }
    const activeIdx = resolved.index;
    if (activeIdx < 0) return;
    const activeLayout = list.getLayout(activeIdx);
    if (!activeLayout) return;
    // With SEPARATOR_ABOVE, non-last cells include a trailing `space.md` gap on their older edge.
    const trailingOlderGap = activeIdx < listData.length - 1 ? space.md : 0;
    const rowsHeight = Math.max(
      0,
      activeLayout.y + activeLayout.height - trailingOlderGap - (endLayout.y + endLayout.height),
    );
    const indicatorHeight = hasEndIndicatorRef.current ? endIndicatorHeightRef.current : 0;
    setViewportAnchor((prev) => updateActiveTurnHeight(prev, rowsHeight + indicatorHeight));
  }, []);

  const onEndIndicatorLayout = useCallback(
    (e: LayoutChangeEvent) => {
      const h = e.nativeEvent.layout.height;
      if (Math.abs(endIndicatorHeightRef.current - h) < VIEWPORT_HEIGHT_EPSILON_PX) return;
      endIndicatorHeightRef.current = h;
      syncActiveTurnHeight();
    },
    [syncActiveTurnHeight],
  );

  const viewportAnchorMetrics = useMemo(
    () => computeViewportAnchorMetrics(viewportAnchor),
    [viewportAnchor],
  );

  useEffect(() => {
    setViewportAnchor((prev) =>
      updateViewportHeight(prev, view.current.h || prev.viewportHeight, baseBottomInsetPx),
    );
  }, [baseBottomInsetPx]);

  useEffect(() => {
    activeTurnEventIdRef.current = null;
    activeTurnBaselineUserIdsRef.current = null;
    endIndicatorHeightRef.current = 0;
    setViewportAnchor((prev) => clearViewportAnchor(prev));
  }, [conv, sessionCleared]);

  useEffect(() => {
    syncActiveTurnHeight();
  }, [hasEndIndicator, streamRows, syncActiveTurnHeight]);

  const end = useMemo(
    (): EndRow => ({
      type: "end",
      id: END_ID,
      working,
      since: agent.statusSince,
      awaiting: !working && !!sends.awaiting,
      inset: bottomInset + MOBILE_CHAT_BOTTOM_CLEARANCE_PX,
      anchorSpacerHeight: viewportAnchorMetrics.bottomSpacerHeight,
      onIndicatorLayout: onEndIndicatorLayout,
      onStop: !sub ? stopTurn : undefined,
      stopping,
    }),
    [working, agent.statusSince, sends.awaiting, bottomInset, viewportAnchorMetrics.bottomSpacerHeight, onEndIndicatorLayout, sub, stopTurn, stopping],
  );
  const more = olderCursor === undefined ? q.data?.more : olderCursor !== null;

  const busyRef = useRef(false);
  /** Until this time, keep pushing to the top as rows get measured (virtualised list). */
  const toTopUntil = useRef(0);
  const [jumping, setJumping] = useState<{ loaded: number } | null>(null);
  const [capped, setCapped] = useState(false);
  const [edges, setEdges] = useState({ bottom: true, top: true, contentHeight: 0, viewportHeight: 0 });
  /**
   * At the newest message: the list stays there when it grows (new rows, the working badge) or
   * shrinks (keyboard, the choice card). Only the user's own scrolling leaves it; the list's own
   * moves while it lays out rows do not.
   */
  const stick = useRef(true);
  const dragging = useRef(false);
  const { keyboardOpen } = useKeyboardState();
  const prevKbOpenRef = useRef(keyboardOpen);
  useEffect(() => {
    const opened = keyboardOpen && !prevKbOpenRef.current;
    prevKbOpenRef.current = keyboardOpen;
    if (!opened || !active) return;
    if (!stick.current && view.current.y >= 120) return;
    stick.current = true;
    dragging.current = false;
    toTopUntil.current = 0;
    listRef.current?.scrollToOffset({ offset: 0, animated: false });
    const raf = requestAnimationFrame(() => {
      if (stick.current && !dragging.current) {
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
    stick.current = true;
    dragging.current = false;
    toTopUntil.current = 0;
    const baseline = new Set<string>();
    for (let i = 0; i < foldedRef.current.length; i += 1) {
      const r = foldedRef.current[i]!;
      if (r.type === "user") baseline.add(r.eventId ?? r.id);
    }
    for (let i = 0; i < rowsRef.current.length; i += 1) {
      const r = rowsRef.current[i]!;
      if (r.type === "user") baseline.add(r.eventId ?? r.id);
    }
    activeTurnBaselineUserIdsRef.current = baseline;
    activeTurnEventIdRef.current = null;
    setViewportAnchor((prev) => activateViewportAnchorForTurn(prev, latestSend));
    listRef.current?.scrollToOffset({ offset: 0, animated: false });
    setEdges((e) => e.bottom ? e : { ...e, bottom: true });
  }, [latestSend, sendsAll]);
  const measureEdges = useCallback(() => {
    const { y, h, content } = view.current;
    const bottom = y < 48;
    const top = content <= 0 || h <= 0 || y + h >= content - 48;
    const nextCanScroll = h > 0 && content > h + MOBILE_SCROLL_OVERFLOW_EPSILON_PX;
    if (dragging.current) stick.current = bottom;
    setEdges((e) => {
      const prevCanScroll = e.viewportHeight > 0 && e.contentHeight > e.viewportHeight + MOBILE_SCROLL_OVERFLOW_EPSILON_PX;
      if (e.bottom === bottom && e.top === top && prevCanScroll === nextCanScroll) return e;
      return { bottom, top, contentHeight: content, viewportHeight: h };
    });
  }, []);
  /**
   * Away from the newest message, the row at the top of the screen holds its place while rows under it
   * grow or arrive (a streamed reply, a new message), as in a list that is not inverted. FlashList's own
   * keeping anchors the row at the bottom edge, which an inverted list turns into the newest row; so it
   * is off, and this anchors the top row's far end instead (the end that stays put while a row grows).
   */
  const hold = useRef<{ key: string; rel: number } | null>(null);
  const corrected = useRef(0);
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
    if (!list || !h || stick.current || dragging.current || Date.now() < toTopUntil.current) return;
    const at = list.props.data?.findIndex((r) => r.id === h.key) ?? -1;
    const l = at < 0 ? undefined : list.getLayout(at);
    if (!l) return;
    const target = l.y + l.height + list.getFirstItemOffset() - h.rel;
    if (Math.abs(target - view.current.y) < 0.5) return;
    view.current.y = target;
    corrected.current = Date.now();
    list.scrollToOffset({ offset: target, animated: false });
  }, []);
  const onScroll = useCallback(
    (e: NativeSyntheticEvent<NativeScrollEvent>) => {
      const { contentOffset, layoutMeasurement, contentSize } = e.nativeEvent;
      view.current = { y: contentOffset.y, h: layoutMeasurement.height, content: contentSize.height };
      measureEdges();
      // Re-anchor on the user's own scrolling, and on a jump once it settles; not on the echo of a correction.
      if (dragging.current || (!stick.current && Date.now() - corrected.current > 150 && Date.now() >= toTopUntil.current)) captureHold();
    },
    [measureEdges, captureHold],
  );
  /** The user let go (no fling) or a fling stopped: take its final offset, then stop following the finger. */
  const endScroll = useCallback(
    (e: NativeSyntheticEvent<NativeScrollEvent>) => {
      onScroll(e);
      dragging.current = false;
    },
    [onScroll],
  );
  /**
   * The content or the list's height changed: keep to the top (jump to start), or back to the newest
   * message if the user let go just short of it. At offset 0 nothing is needed: the list grows away from it.
   */
  const settle = useCallback(() => {
    if (Date.now() < toTopUntil.current) listRef.current?.scrollToEnd({ animated: false });
    else if (stick.current && !dragging.current && view.current.y > 0) {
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
  if (resolvedAnchorId !== anchorId) setAnchorId(resolvedAnchorId);
  // Away from the newest message, rows that arrive wait below until the reader comes back (the jump button
  // counts them): FlashList keeps row sizes by position, so a row inserted under a reader would shift the
  // rows on screen for a frame or two. Rows already shown still grow in place, and keepReading holds the view.
  const data = useMemo((): ListRow[] => [end, ...(unread ? streamRows.slice(unread) : streamRows)], [end, streamRows, unread]);

  const mountedRef = useRef(true);
  const jumpTimersRef = useRef<Array<ReturnType<typeof setTimeout>>>([]);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      for (const timerId of jumpTimersRef.current) clearTimeout(timerId);
      jumpTimersRef.current = [];
    };
  }, []);

  /** Fetch one older page; returns the next cursor (null at the beginning). */
  async function fetchOlder(before: string, limit: number): Promise<{ next: string | null; count: number }> {
    const req = sessionGuardRef.current;
    const res = await call(agent.deviceId, "session.events", { agent: req.agentKey, sub, limit, before });
    if (!mountedRef.current) return { next: null, count: 0 };
    const cur = sessionGuardRef.current;
    if (cur.agentKey !== req.agentKey || cur.sub !== req.sub || cur.session !== req.session) {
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
    });
    failedOlderCursorRef.current = null;
    setOlderCursor(next);
    return { next, count: res.events.length };
  }

  const backfilledConvRef = useRef<string | null>(null);
  const fetchOlderRef = useRef(fetchOlder);
  fetchOlderRef.current = fetchOlder;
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
    const cursor = olderCursor ?? q.data?.nextBefore ?? first?.pos ?? null;
    if (!cursor || !shouldTriggerMobileLoadOlder({ more, busy: busyRef.current, cursor, failedCursor: failedOlderCursorRef.current })) {
      return;
    }
    busyRef.current = true;
    setLoadingOlder(true);
    try {
      await fetchOlder(cursor, 120);
    } catch {
      // Stop spinning on every onEndReached tick for the same failing cursor until cursor/session changes.
      failedOlderCursorRef.current = cursor;
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setLoadingOlder(false);
    }
  }

  /** Load pages (300 each) until the beginning or ~5000 events, then scroll to the very top. */
  async function jumpToStart() {
    if (busyRef.current || !mountedRef.current) return;
    const req = sessionGuardRef.current;
    busyRef.current = true;
    let cursor: string | null = more ? olderCursor ?? q.data?.nextBefore ?? events[0]?.pos ?? null : null;
    let total = events.length;
    setJumping({ loaded: total });
    setCapped(false);
    try {
      while (cursor && total < JUMP_CAP) {
        if (!mountedRef.current) return;
        const curBefore = sessionGuardRef.current;
        if (curBefore.agentKey !== req.agentKey || curBefore.sub !== req.sub || curBefore.session !== req.session) {
          return;
        }
        const r = await fetchOlder(cursor, 300);
        if (!mountedRef.current) return;
        const curAfter = sessionGuardRef.current;
        if (curAfter.agentKey !== req.agentKey || curAfter.sub !== req.sub || curAfter.session !== req.session) {
          return;
        }
        total += r.count;
        cursor = r.count ? r.next : null;
        setJumping({ loaded: total });
      }
      if (cursor && mountedRef.current) setCapped(true);
    } catch {
      /* show what we have */
    } finally {
      busyRef.current = false;
      if (!mountedRef.current) return;
      setJumping(null);
      toTopUntil.current = Date.now() + 4000;
      stick.current = false;
      hold.current = null;
      setViewportAnchor((prev) => markUserScrolledAway(prev));
      const t1 = setTimeout(() => {
        if (!mountedRef.current) return;
        listRef.current?.scrollToEnd({ animated: false });
      }, 120);
      const t2 = setTimeout(() => {
        if (!mountedRef.current) return;
        if (!stick.current && !dragging.current) captureHold();
      }, 4100);
      jumpTimersRef.current.push(t1, t2);
    }
  }

  const liveBusyAgent = isMobileLiveBusyAgent({
    exitedToShell,
    isShell: Boolean(agent.isShell),
    status: agent.status,
  });
  const isMainInitialLoading = Boolean(
    !sub &&
      canFetchSession &&
      !rows.length &&
      !((sessionEnded && !liveBusyAgent) || (exitedToShell && !agent.sessionKey)) &&
      !sessionCleared &&
      (q.isLoading || (q.isFetching && !q.data)),
  );
  const initialLoadingKey = isMainInitialLoading ? conv : null;
  const [revealedLoadingKey, setRevealedLoadingKey] = useState<string | null>(null);
  useEffect(() => {
    if (!initialLoadingKey) return;
    const timer = setTimeout(() => setRevealedLoadingKey(initialLoadingKey), MOBILE_INITIAL_LOADING_REVEAL_MS);
    return () => clearTimeout(timer);
  }, [initialLoadingKey]);
  const showInitialLoadingPill = Boolean(initialLoadingKey && revealedLoadingKey === initialLoadingKey);
  const onListContentSizeChange = useCallback((_: number, height: number) => {
    view.current.content = height;
    syncActiveTurnHeight();
    settle();
  }, [settle, syncActiveTurnHeight]);
  const onListLayout = useCallback((e: LayoutChangeEvent) => {
    const nextHeight = e.nativeEvent.layout.height;
    view.current.h = nextHeight;
    setViewportAnchor((prev) => updateViewportHeight(prev, nextHeight, baseBottomInsetPxRef.current));
    settle();
  }, [settle]);
  const onListScrollBeginDrag = useCallback(() => {
    toTopUntil.current = 0;
    dragging.current = true;
    setViewportAnchor((prev) => markUserScrolledAway(prev));
  }, []);
  const onCommitLayout = useCallback(() => {
    syncActiveTurnHeight();
    keepReading();
  }, [keepReading, syncActiveTurnHeight]);
  const onListMomentumBegin = useCallback(() => {
    dragging.current = true;
  }, []);
  const hasNonPendingRows = useMemo(() => rows.some((row) => row.type !== "pending"), [rows]);
  const listFooterElement = useMemo(
    () =>
      more ? (
        <View style={{ alignItems: "center", paddingVertical: space.md, minHeight: 40 }}>
          {loadingOlder ? <PocketSpinner size={16} /> : null}
        </View>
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
  if (sub && q.isLoading && !rows.length) {
    return (
      <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: space.sm }}>
        <PocketSpinner size={28} />
        <Text style={{ color: p.faint, fontSize: 12 }}>正在接收对话…</Text>
      </View>
    );
  }
  if (sub && q.isError && !rows.length) {
    return <EmptyState mood="waiting" title="对话没加载出来" body={(q.error as Error).message} action={<PocketButton variant="text" onPress={() => q.refetch()}>再试一次</PocketButton>} />;
  }
  if (sub && !rows.length) return <EmptyState mood="sleepy" title="还没有对话" />;
  const showEndedRecovery = !sub && ((sessionEnded && !liveBusyAgent) || (exitedToShell && !agent.sessionKey));
  const connectionNote = !linkOnline && streamState !== "live"
    ? "和服务器断开了，正在重连"
    : showEndedRecovery
      ? null
      : streamState === "stale" || (streamState === "error" && !waitingForSession)
        ? "实时更新暂时中断，正在重试"
        : q.isError && streamState !== "live" ? "对话同步失败，正在重试" : null;

  return (
    <MdImageContext.Provider value={renderMarkdownImage}>
    <SubCtx.Provider value={subCtx}>
      <View style={{ flex: 1 }}>
        {showEndedRecovery ? (
          <View
            style={{
              flexShrink: 0,
              marginTop: 6,
              marginHorizontal: space.lg,
              marginBottom: 4,
              flexDirection: "row",
              alignItems: "center",
              gap: space.sm,
              paddingHorizontal: space.md,
              paddingVertical: space.xs,
              borderRadius: radius.md,
              backgroundColor: p.surface2,
              borderWidth: 1,
              borderColor: p.divider,
            }}
          >
            <MaterialCommunityIcons name="alert-circle-outline" size={16} color={p.accentText} />
            <Text style={{ flex: 1, minWidth: 0, color: p.ink, fontSize: 12 }}>
              终端会话已退出，旧记录已清空
            </Text>
            {onSwitchToTerminal ? (
              <PocketButton variant="soft" onPress={onSwitchToTerminal}>
                查看终端
              </PocketButton>
            ) : null}
          </View>
        ) : !sub && sessionCleared && !rows.length ? (
          <Text style={{ textAlign: "center", color: p.muted, fontSize: 12, paddingVertical: space.sm }}>已开启新对话</Text>
        ) : showInitialLoadingPill ? (
          <View
            pointerEvents="none"
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "center",
              gap: 6,
              paddingVertical: space.sm,
            }}
          >
            <PocketSpinner size={12} color={p.muted} />
            <Text style={{ color: p.faint, fontSize: 12 }}>正在同步对话…</Text>
          </View>
        ) : null}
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
          onCommitLayoutEffect={onCommitLayout}
          contentContainerStyle={CHAT_LIST_CONTENT_STYLE}
          // Inverted: the list "end" is the top of the conversation. Older pages append there,
          // so what is on screen keeps its place.
          onEndReached={loadOlder}
          onEndReachedThreshold={1.5}
          onScroll={onScroll}
          scrollEventThrottle={64}
          onContentSizeChange={onListContentSizeChange}
          onLayout={onListLayout}
          onScrollBeginDrag={onListScrollBeginDrag}
          // A slow drag ends without momentum; a fling's momentum is still the user's scroll.
          onScrollEndDrag={endScroll}
          onMomentumScrollBegin={onListMomentumBegin}
          onMomentumScrollEnd={endScroll}
          ListFooterComponent={listFooterElement}
          keyboardDismissMode={Platform.OS === "ios" ? "interactive" : "on-drag"}
          keyboardShouldPersistTaps="handled"
        />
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
              onPress={() => {
                stick.current = true;
                dragging.current = false;
                listRef.current?.scrollToOffset({ offset: 0, animated: true });
              }}
            />
          ) : null}
        </View>
        {/* Quiet is not broken: only say so when the link is down or the computer reports it cannot read the session. */}
        {connectionNote ? (
          <View pointerEvents="none" style={{ position: "absolute", top: 4, alignSelf: "center", paddingHorizontal: 10, minHeight: 24, justifyContent: "center", borderRadius: radius.pill, backgroundColor: p.surface2 }}>
            <Text style={{ color: p.faint, fontSize: 11 }}>{connectionNote}</Text>
          </View>
        ) : null}
        <PocketToast
          visible={capped}
          message={`对话太长，只载入了最近约 ${JUMP_CAP} 条，这里是已载入部分的开头`}
          tone="info"
          duration={2800}
          bottom={24}
          onDismiss={() => setCapped(false)}
        />
        <MobileLightboxModal
          visible={lightboxState !== null}
          items={lightboxState?.items ?? []}
          index={lightboxState?.index ?? 0}
          onIndexChange={(next) => setLightboxState((prev) => (prev ? { ...prev, index: next } : null))}
          onClose={() => setLightboxState(null)}
        />
      </View>
    </SubCtx.Provider>
    </MdImageContext.Provider>
  );
}

const JUMP_CAP = 5000;
/** Named TTL / grace boundaries mirroring `mobileChatDedup.ts` for precision one-shot followSends deadlines. */
const FOLLOW_DEADLINE_MARGIN_MS = 100;
const FOLLOW_MAX_TIMER_DELAY_MS = 2 * 3_600_000;
const FOLLOW_SLASH_SENT_TTL_MS = 8_000;
const FOLLOW_WAIT_GRACE_MS = 10_000;
const FOLLOW_SHORT_GRACE_MS = 15_000;
const FOLLOW_AWAIT_MS = 60_000;
const FOLLOW_SENT_TTL_MS = 3 * 60_000;
const FOLLOW_ECHO_KEEP_MS = 15 * 60_000;
const FOLLOW_FAILED_TTL_MS = 30 * 60_000;
const FOLLOW_QUEUED_TTL_MS = 2 * 3_600_000;
/** Refresh interval for the isolated working elapsed leaf ticker (0 parent Chat re-renders). */
const WORKING_ELAPSED_TICK_MS = 1_000;
/** Stall-recovery cadence when a working agent receives no live SSE frames on Mobile. */
const MOBILE_WORKING_STREAM_STALL_POLL_MS = 6_000;
const MOBILE_WORKING_STREAM_STALL_CHECK_MS = 3_000;
const MOBILE_WARM_FOLD_CACHE_MAX = 16;
const EMPTY_SUB_CALL_MAP = new Map<string, SubSession>();
const CHAT_LIST_CONTENT_STYLE = { paddingHorizontal: space.lg, paddingTop: space.md, paddingBottom: space.xxl } as const;
const warmMobileFoldCache = new Map<string, MobileIncrementalFoldCache>();
function extractListRowKey(r: ListRow): string {
  return r.id;
}
function getWarmMobileFoldCache(key: string): MobileIncrementalFoldCache | null {
  const hit = warmMobileFoldCache.get(key);
  if (!hit) return null;
  warmMobileFoldCache.delete(key);
  warmMobileFoldCache.set(key, hit);
  return hit;
}
function setWarmMobileFoldCache(key: string, cache: MobileIncrementalFoldCache): void {
  warmMobileFoldCache.delete(key);
  warmMobileFoldCache.set(key, cache);
  if (warmMobileFoldCache.size > MOBILE_WARM_FOLD_CACHE_MAX) {
    const oldest = warmMobileFoldCache.keys().next().value;
    if (oldest !== undefined) warmMobileFoldCache.delete(oldest);
  }
}
const MOBILE_FOLD_OPTS: FoldEventsOptions = {
  isAskResult: (output, questions) => isAskQuestionResultOutput(output, questions),
};

function computeNextPendingFollowDeadlineMs(
  sendsAll: readonly PendingSend[] | undefined,
  awaiting: boolean,
  agentStatus: Agent["status"],
  nowMs: number,
): number | null {
  if (!sendsAll?.length) return null;
  let earliest = Infinity;
  const consider = (ts: number) => {
    if (ts > nowMs && ts < earliest) earliest = ts;
  };
  let latestNonFailedTs = 0;
  for (let i = 0; i < sendsAll.length; i += 1) {
    const x = sendsAll[i]!;
    if (x.state !== "failed" && x.ts > latestNonFailedTs) latestNonFailedTs = x.ts;
    if (x.echo) {
      consider(x.ts + FOLLOW_ECHO_KEEP_MS);
      continue;
    }
    const sinceSent = x.sentAt ?? x.ts;
    if (x.state === "queued") {
      if (x.waiting && agentStatus !== "working") consider(sinceSent + FOLLOW_WAIT_GRACE_MS);
      consider(x.ts + FOLLOW_QUEUED_TTL_MS);
    } else if (x.state === "sent") {
      if (isMobileSlashText(x.text)) {
        consider(sinceSent + FOLLOW_SLASH_SENT_TTL_MS);
      } else {
        if (!x.waiting) consider(sinceSent + FOLLOW_SHORT_GRACE_MS);
        consider(sinceSent + FOLLOW_SENT_TTL_MS);
      }
    } else if (x.state === "uncertain") {
      if (isMobileSlashText(x.text)) consider(x.ts + FOLLOW_SHORT_GRACE_MS);
      consider(x.ts + FOLLOW_FAILED_TTL_MS);
    } else if (x.state === "failed") {
      consider(x.ts + FOLLOW_FAILED_TTL_MS);
    }
  }
  if (awaiting && latestNonFailedTs > 0) {
    consider(latestNonFailedTs + (agentStatus === "blocked" ? FOLLOW_SHORT_GRACE_MS : FOLLOW_AWAIT_MS));
  }
  return Number.isFinite(earliest) ? earliest : null;
}

function workedFor(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return "刚开始";
  const m = Math.floor(s / 60);
  return m < 60 ? `${m} 分钟` : m % 60 ? `${Math.floor(m / 60)} 小时 ${m % 60} 分` : `${Math.floor(m / 60)} 小时`;
}

/** Isolated 1Hz elapsed ticker leaf component so `SessionChatView` never re-renders on timer ticks. */
const WorkingElapsedText = memo(function WorkingElapsedText({ since }: { since?: number }) {
  const p = usePalette();
  const [label, setLabel] = useState(() => (since ? workedFor(Date.now() - since) : "刚开始"));
  useEffect(() => {
    if (!since) {
      setLabel("刚开始");
      return;
    }
    const update = () => {
      const next = workedFor(Date.now() - since);
      setLabel((prev) => (prev === next ? prev : next));
    };
    update();
    const t = setInterval(update, WORKING_ELAPSED_TICK_MS);
    return () => clearInterval(t);
  }, [since]);
  return (
    <Text style={{ color: p.muted, fontSize: 12.5, fontFamily: fonts.bodySemi }}>
      正在思考 · {label}
    </Text>
  );
});

/** Flat one-line working status without a surrounding card. */
const WorkingBadge = memo(function WorkingBadge({
  since,
  onStop,
  stopping,
}: {
  since?: number;
  onStop?: () => void;
  stopping?: boolean;
}) {
  const p = usePalette();
  return (
    <View
      accessibilityLiveRegion="polite"
      style={{ flexDirection: "row", alignItems: "center", gap: 7, paddingTop: space.sm, paddingHorizontal: 4, paddingRight: 14 }}
    >
      <View
        style={{
          width: 22,
          height: 22,
          borderRadius: 7,
          backgroundColor: p.accentContainer,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <PocketSpinner size={12} color={p.primary} />
      </View>
      <WorkingElapsedText since={since} />
      {onStop ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="停止当前轮"
          disabled={stopping}
          onPress={onStop}
          hitSlop={6}
          style={({ pressed }) => ({
            flexDirection: "row",
            alignItems: "center",
            gap: 4,
            paddingHorizontal: 9,
            paddingVertical: 3.5,
            borderRadius: radius.pill,
            backgroundColor: pressed ? p.surface3 : p.accentContainer,
            opacity: stopping ? 0.55 : 1,
            marginLeft: "auto",
          })}
        >
          <View style={{ width: 8, height: 8, borderRadius: 2, backgroundColor: p.accentText }} />
          <Text style={{ color: p.accentText, fontFamily: fonts.bodyBold, fontSize: 11.5 }}>停止</Text>
        </Pressable>
      ) : null}
    </View>
  );
});

/** Compact 32x32 translucent edge-hugging scroll capsule for chat "到开头 / 到最新" jumps. */
function JumpButton({ icon, label, badge, onPress }: { icon: "arrow-collapse-up" | "arrow-collapse-down"; label: string; badge?: number; onPress: () => void }) {
  const p = usePalette();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      hitSlop={6}
      style={({ pressed }) => ({
        width: 32,
        height: 32,
        borderRadius: 16,
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: pressed ? p.surface3 : p.surface,
        borderWidth: 1,
        borderColor: p.lineSoft,
        opacity: pressed ? 0.96 : 0.84,
        shadowColor: p.shadow,
        shadowOpacity: p.dark ? 0 : 0.1,
        shadowRadius: 4,
        shadowOffset: { width: 0, height: 1 },
        elevation: p.dark ? 0 : 1,
      })}
    >
      <MaterialCommunityIcons name={icon} size={15} color={p.muted} />
      {badge ? (
        <View style={{ position: "absolute", top: -4, right: -4, minWidth: 16, height: 16, borderRadius: 8, paddingHorizontal: 4, alignItems: "center", justifyContent: "center", backgroundColor: p.primary, borderWidth: 1.5, borderColor: p.surface }}>
          <Text style={{ color: p.onPrimary, fontFamily: fonts.monoBold, fontSize: 9.5 }}>{badge > 99 ? "99+" : badge}</Text>
        </View>
      ) : null}
    </Pressable>
  );
}
