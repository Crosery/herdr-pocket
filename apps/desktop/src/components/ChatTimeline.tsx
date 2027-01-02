import { PeerMessageRow } from "./PeerMessageRow";
import { ChatDeliverableList } from "./ChatDeliverableList";
import { useChatTimelineVirtualWindow, VirtualTimelineRowSlot } from "./chatTimelineVirtualizer";
import { MobileAttachmentChipWeb } from "../mobile/MobileAttachmentChipWeb";
import { subscribeSecondTick } from "../lib/energyClock";
import { memo, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import {
  AlertCircle,
  Bot,
  Brain,
  Check,
  ChevronRight,
  Copy,
  Cpu,
  Eraser,
  ExternalLink,
  FileEdit,
  FileText,
  Film,
  FolderOpen,
  Globe,
  Image as ImageIcon,
  Info,
  ListChecks,
  Maximize2,
  MessageSquareMore,
  Paperclip,
  Play,
  RotateCcw,
  Search,
  Terminal,
  Wrench,
  X,
} from "lucide-react";
import {
  extractAskQuestionAnswers,
  isAttachedPathLine,
  isQuestionToolName,
  parseAskQuestionInput,
  summarizeAskQuestionAnswer,
  type ProjectedInteractiveQuestionItem,
  type ProjectedStatusUpdateItem,
  type SubSession,
} from "@herdr-pocket/protocol";
import { copyToClipboard, detectPlatform } from "../lib/bridge";
import { revealInFolderShortLabel } from "../lib/localFileActions";
import { openFileExternally, resolveDisplayFullPath, revealFileInFolder } from "../lib/mediaFileActions";
import { isActivityGroupTurnWorking, resolveActivityGroupActive, resolveActivityGroupInitialOpen, resolveNextActivityGroupOpen } from "../lib/activityGroupOpenState";
import { createMediaProbe } from "../lib/chatImageBoundary";
import {
  extractImageTargets,
  extractToolStepImages,
  extractVideoTargets,
  hasPotentialImageExt,
  hasPotentialVideoExt,
  isChatImageKnownMissing,
  markChatImageMissing,
  normalizeFileUriPath,
  OPTIONAL_IMAGE_ATTR,
  parseMessageImageSegments,
  parseMessageVideoSegments,
} from "../lib/chatImages";
import { formatDropBytes, kindBadge } from "../lib/dropPreview";
import { useLocalHostDeviceId } from "../lib/fonts";
import {
  getCachedInlineVideoPoster,
  INLINE_VIDEO_INTERSECT_ROOT_MARGIN,
  INLINE_VIDEO_POSTER_JPEG_QUALITY,
  INLINE_VIDEO_POSTER_MAX_PX,
  inlineVideoSlotPool,
  resolveInlineVideoMountDecision,
  setCachedInlineVideoPoster,
} from "../lib/inlineVideoBudget";
import { releaseMediaElement } from "../lib/mediaPlayerController";
import { native } from "../lib/native";
import { RichMarkdown } from "../lib/markdown";
import { RemoteLinkScope } from "../lib/inAppLinkRouter";
import { looksLikeClickableFilePath } from "../lib/openFileTarget";
import { useInlineVideoScope, useInlineVideoSource } from "../lib/useInlineVideoSource";
import {
  extractInlineEditDiff,
  extractTodoEntries,
  prettyMaybeJson,
  toolInputFilePath,
  type ChatRow,
  type ParsedTodoEntry,
  type ToolCategory,
  type ToolStep,
} from "../lib/chatFold";
import {
  createLiveArrivalTracker,
  extractThinkingPreview,
  normalizeReasoningText,
  updateLiveArrivalTracker,
  useSmoothStreamText,
  type LiveArrivalItem,
  type LiveArrivalTracker,
} from "../lib/smoothStream";
import { DESKTOP_THUMB_DEFAULT_MAX_PX, DESKTOP_THUMB_RPC_TIMEOUT_MS, buildInlineImageCardStyle, getCachedChatImageDimensions, getCachedChatThumbnailUrl, isImmediateImageSrc, loadCachedChatThumbnail, makeChatImageDimensionKey, recordCachedChatImageDimensions, type ImageIntrinsicDimensions } from "../lib/mediaReadQueue";
import { buildScopedThumbnailCachePath, classifyThumbnailLoadFailure } from "../lib/chunkedMediaFetch";
import { rpcCall } from "../lib/relay";
import { PocketLightbox, type LightboxItem } from "./PocketLightbox";
import { PocketVideoPlayer } from "./PocketMediaPlayer";
import { PocketCheckbox, useToast } from "./PocketUI";
import { computeDesktopTurnDiffByAnchorRow, TurnDiffBadgeWithDrawer } from "./TurnDiffBadgeDrawer";
import type { TurnDiffSummary } from "@herdr-pocket/protocol";
import { SubtaskList } from "./SubtaskList";
import { resolveTimelineTurn, type TimelineTurn } from "../lib/liveTurnPresentation";
import {
  formatProjectedToolStepLabel,
  formatProjectedToolStepPreview,
  projectDesktopTimelineRows,
  toTodoChecklistEntries,
  type ProjectedAssistantMeta,
} from "../lib/timelineEventProjection";
import { CompactTraceViewport } from "./CompactTraceViewport";
import { classifyToolStepAction, isManagedTask, sanitizeThinkingPreviewText, useCompactTraceStyle } from "../lib/compactTraceMode";
import { readTraceCollapseChoice, usePersistentTraceOpen } from "../lib/traceCollapseState";
import "../styles/chat-tools.css";
import "../styles/chat-video.css";
import "../styles/chat-stream.css";

const STEP_WINDOW = 50;
const IO_PREVIEW_LIMIT = 4000;

export const ChatInlineImageThumb = memo(function ChatInlineImageThumb({
  target,
  agentKey,
  deviceId,
  cwd,
  onOpenFile,
  fallbackPath = false,
  showNamePill = false,
}: {
  target: string;
  agentKey?: string;
  deviceId?: string;
  cwd?: string;
  onOpenFile?: (target: string) => void;
  fallbackPath?: boolean;
  showNamePill?: boolean;
}) {
  const localId = useLocalHostDeviceId();
  const isLocal = Boolean(deviceId && localId && deviceId === localId);
  const localUrl = useMemo(
    () => (isLocal ? native.localFileStreamUrl(target, cwd, { thumbMaxPx: DESKTOP_THUMB_DEFAULT_MAX_PX }) : null),
    [cwd, isLocal, target],
  );
  const scopedCachePath = useMemo(() => buildScopedThumbnailCachePath(target, cwd), [cwd, target]);
  const dimKey = useMemo(() => makeChatImageDimensionKey(deviceId ?? "local", scopedCachePath), [deviceId, scopedCachePath]);
  const cachedThumbUrl = useMemo(
    () =>
      !localUrl && deviceId
        ? getCachedChatThumbnailUrl(deviceId, scopedCachePath, DESKTOP_THUMB_DEFAULT_MAX_PX)
        : null,
    [deviceId, localUrl, scopedCachePath],
  );
  const [remoteUrl, setRemoteUrl] = useState<string | null>(() => cachedThumbUrl);
  const [dims, setDims] = useState<ImageIntrinsicDimensions | null>(() => getCachedChatImageDimensions(dimKey));
  const [retryNonce, setRetryNonce] = useState(0);
  const knownMissing = isChatImageKnownMissing(target, cwd);
  const [status, setStatus] = useState<"idle" | "loading" | "ready" | "error" | "gone">(() =>
    knownMissing ? "gone" : localUrl || cachedThumbUrl ? "ready" : "idle",
  );
  const [visible, setVisible] = useState(() => Boolean(isLocal || cachedThumbUrl));
  const ref = useRef<HTMLButtonElement | null>(null);
  const markGone = useCallback(() => {
    // If a cached remote blob URL was evicted from the bounded LRU while mounted off-screen,
    // reset to idle so it can re-fetch cleanly instead of marking the file permanently missing.
    if (
      !localUrl &&
      remoteUrl &&
      deviceId &&
      !getCachedChatThumbnailUrl(deviceId, scopedCachePath, DESKTOP_THUMB_DEFAULT_MAX_PX)
    ) {
      setRemoteUrl(null);
      setStatus("idle");
      return;
    }
    markChatImageMissing(target, cwd);
    setStatus("gone");
  }, [cwd, deviceId, localUrl, remoteUrl, scopedCachePath, target]);

  useEffect(() => {
    // Cached object URLs are owned by `mediaReadQueue`'s bounded LRU (revoked only on eviction),
    // so re-mounting or switching panes renders immediately in 0 ms without duplicate RPCs.
    const cached =
      !localUrl && deviceId
        ? getCachedChatThumbnailUrl(deviceId, scopedCachePath, DESKTOP_THUMB_DEFAULT_MAX_PX)
        : null;
    setRemoteUrl(cached);
    setDims(getCachedChatImageDimensions(dimKey));
    setStatus(isChatImageKnownMissing(target, cwd) ? "gone" : localUrl || cached ? "ready" : "idle");
    if (localUrl || cached) setVisible(true);
  }, [cwd, deviceId, dimKey, localUrl, scopedCachePath, target]);

  useEffect(() => {
    if (localUrl || remoteUrl || visible || !ref.current) return;
    const obs = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setVisible(true);
          obs.disconnect();
        }
      },
      { rootMargin: "120px" },
    );
    obs.observe(ref.current);
    return () => obs.disconnect();
  }, [localUrl, remoteUrl, visible]);

  useEffect(() => {
    if (localUrl || remoteUrl || !visible || !deviceId || !agentKey) return;
    if (isChatImageKnownMissing(target, cwd)) return;
    const cached = getCachedChatThumbnailUrl(deviceId, scopedCachePath, DESKTOP_THUMB_DEFAULT_MAX_PX);
    if (cached) {
      setRemoteUrl(cached);
      setStatus("ready");
      return;
    }
    let dead = false;
    setStatus("loading");
    const req = loadCachedChatThumbnail({
      deviceId,
      path: scopedCachePath,
      maxPx: DESKTOP_THUMB_DEFAULT_MAX_PX,
      fetcher: () =>
        rpcCall(
          deviceId,
          "files.read",
          {
            agent: agentKey,
            path: target,
            ...(cwd ? { cwd } : {}),
            thumbnail: true,
            thumbMaxPx: DESKTOP_THUMB_DEFAULT_MAX_PX,
          },
          DESKTOP_THUMB_RPC_TIMEOUT_MS,
        ),
    });
    void req.promise
      .then((url) => {
        if (dead) return;
        if (url) {
          setRemoteUrl(url);
          const parsedDims = getCachedChatImageDimensions(dimKey);
          if (parsedDims) setDims(parsedDims);
          setStatus("ready");
          return;
        }
        // Empty payload without an explicit not_found/forbidden error (e.g. truncated oversized
        // source or transient encode miss): remain clickable/retryable instead of vanishing forever.
        setStatus("error");
      })
      .catch((err) => {
        if (dead) return;
        if (classifyThumbnailLoadFailure(err) === "permanent") {
          markGone();
        } else {
          setStatus("error");
        }
      });
    return () => {
      dead = true;
      req.cancel();
    };
  }, [agentKey, cwd, deviceId, dimKey, localUrl, markGone, remoteUrl, retryNonce, scopedCachePath, target, visible]);

  const cardStyle = useMemo(() => buildInlineImageCardStyle(dims) as CSSProperties | undefined, [dims]);
  if (status === "gone") {
    if (!fallbackPath) return null;
    const normalizedTarget = normalizeFileUriPath(target);
    const fullPath = resolveDisplayFullPath({ path: normalizedTarget, agentCwd: cwd }) || normalizedTarget;
    const baseName = normalizedTarget.split(/[\\/]/).filter(Boolean).pop() || normalizedTarget;
    return onOpenFile ? (
      <button
        type="button"
        className="chat-img-fallback"
        title={`打开路径 ${fullPath}`}
        onClick={() => onOpenFile(normalizedTarget)}
      >
        <ImageIcon size={12} />
        <span className="mono truncate">{baseName}</span>
      </button>
    ) : (
      <span className="chat-img-fallback" title={fullPath}>
        <ImageIcon size={12} />
        <span className="mono truncate">{normalizedTarget}</span>
      </span>
    );
  }
  const src = localUrl ?? remoteUrl;
  const normalizedTarget = normalizeFileUriPath(target);
  if (!localUrl && !agentKey) {
    if (!fallbackPath) return null;
    return (
      <span className="chat-img-fallback" title={normalizedTarget}>
        <ImageIcon size={12} />
        <span className="mono truncate">{normalizedTarget}</span>
      </span>
    );
  }
  const name = normalizedTarget.split(/[\\/]/).filter(Boolean).pop() || normalizedTarget;

  return (
    <button ref={ref} type="button" data-has-dims={dims ? "true" : undefined} style={cardStyle} className={`chat-img-card${status === "loading" || (!src && status !== "error") ? " loading" : ""}${status === "error" ? " is-retry" : ""}`} title={status === "error" ? `预览加载超时，点击重试或查看 ${target}` : `查看图片 ${target}`} onClick={() => { if (status === "error" && !localUrl) { setStatus("idle"); setRetryNonce((n) => n + 1); return; } onOpenFile?.(target); }}>
      {src ? (
        <img src={src} alt={name} width={dims?.width} height={dims?.height} loading={isImmediateImageSrc(src) || Boolean(localUrl) ? "eager" : "lazy"} decoding={isImmediateImageSrc(src) ? "sync" : "async"} {...{ [OPTIONAL_IMAGE_ATTR]: "" }} onLoad={(e) => { const nw = e.currentTarget.naturalWidth, nh = e.currentTarget.naturalHeight; if (nw > 0 && nh > 0) { const next = recordCachedChatImageDimensions(dimKey, nw, nh); if (next && (dims?.width !== next.width || dims?.height !== next.height)) setDims(next); } }} onError={markGone} />
      ) : (
        <span className="chat-img-skel"><ImageIcon size={16} /><span className="truncate">{status === "error" ? `重试预览 · ${name}` : name}</span></span>
      )}
      {showNamePill && src ? <span className="chat-img-name-pill truncate" aria-hidden="true">{name}</span> : null}
    </button>
  );
});

export const CHAT_IMG_GALLERY_FOLD_LIMIT = 8;
export const CHAT_IMG_GALLERY_VISIBLE_WHEN_FOLDED = 7;

export function prepareInlineImageStripTargets(
  targets: readonly string[],
  expanded = false,
): {
  uniqueTargets: string[];
  visibleTargets: string[];
  hiddenCount: number;
  layoutMode: "solo" | "pair" | "gallery";
  canCollapse: boolean;
} {
  const uniqueTargets: string[] = [];
  const seen = new Set<string>();
  for (const raw of targets) {
    const t = typeof raw === "string" ? raw : "";
    if (!t || seen.has(t)) continue;
    seen.add(t);
    uniqueTargets.push(t);
  }
  const total = uniqueTargets.length;
  const layoutMode: "solo" | "pair" | "gallery" =
    total <= 1 ? "solo" : total === 2 ? "pair" : "gallery";
  const canCollapse = total > CHAT_IMG_GALLERY_FOLD_LIMIT;
  if (canCollapse && !expanded) {
    const visibleTargets = uniqueTargets.slice(0, CHAT_IMG_GALLERY_VISIBLE_WHEN_FOLDED);
    return {
      uniqueTargets,
      visibleTargets,
      hiddenCount: total - visibleTargets.length,
      layoutMode,
      canCollapse,
    };
  }
  return {
    uniqueTargets,
    visibleTargets: uniqueTargets,
    hiddenCount: 0,
    layoutMode,
    canCollapse,
  };
}

export interface InlineDirectImageItem {
  id: string;
  name: string;
  mime?: string;
  size?: number;
  width?: number;
  height?: number;
  /** Immediate URL (`data:` or `blob:`) when already resolved. */
  src?: string;
  /** Optional async loader for authenticated Relay attachment blobs. */
  loadSrc?: () => Promise<string | null>;
  /** Optional cache eviction hook invoked when a cached blob URL fails to decode so retry fetches fresh bytes. */
  onEvictSrc?: (failedSrc?: string) => void;
}

const DirectInlineImageThumb = memo(function DirectInlineImageThumb({
  item,
  effectiveSrc,
  onResolved,
  onInvalidated,
  onOpen,
  showNamePill = false,
}: {
  item: InlineDirectImageItem;
  effectiveSrc?: string;
  onResolved: (id: string, src: string) => void;
  onInvalidated: (id: string, failedSrc: string) => void;
  onOpen: (id: string) => void;
  showNamePill?: boolean;
}) {
  const [loading, setLoading] = useState(false);
  const [hasError, setHasError] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);
  const src = effectiveSrc ?? null;
  const dimKey = useMemo(() => makeChatImageDimensionKey("direct", item.id), [item.id]);
  const propDims = useMemo<ImageIntrinsicDimensions | null>(
    () => (item.width && item.height && item.width > 0 && item.height > 0 ? { width: Math.round(item.width), height: Math.round(item.height) } : null),
    [item.height, item.width],
  );
  const [cachedDims, setCachedDims] = useState<ImageIntrinsicDimensions | null>(() => propDims ?? getCachedChatImageDimensions(dimKey));
  const dims = propDims ?? cachedDims;
  useEffect(() => { if (!propDims) setCachedDims(getCachedChatImageDimensions(dimKey)); }, [dimKey, propDims]);
  const cardStyle = useMemo(() => buildInlineImageCardStyle(dims) as CSSProperties | undefined, [dims]);

  useEffect(() => {
    if (src) {
      setLoading(false);
      setHasError(false);
      return;
    }
    if (hasError) {
      setLoading(false);
      return;
    }
    if (!item.loadSrc) {
      setHasError(true);
      return;
    }
    let alive = true;
    setLoading(true);
    void item
      .loadSrc()
      .then((loaded) => {
        if (!alive) return;
        setLoading(false);
        if (loaded) {
          onResolved(item.id, loaded);
        } else {
          setHasError(true);
        }
      })
      .catch(() => {
        if (alive) {
          setLoading(false);
          setHasError(true);
        }
      });
    return () => {
      alive = false;
    };
  }, [hasError, item, onResolved, retryNonce, src]);

  return (
    <button type="button" data-has-dims={dims ? "true" : undefined} style={cardStyle} className={`chat-img-card${loading || (!src && !hasError) ? " loading" : ""}${hasError ? " is-retry" : ""}`} title={hasError ? `加载失败，点击重试 ${item.name}` : `查看图片 ${item.name}`} aria-label={hasError ? `重新加载图片 ${item.name}` : `查看图片 ${item.name}`} onClick={() => { if (hasError) { item.onEvictSrc?.(); setHasError(false); setRetryNonce((n) => n + 1); return; } if (!src) return; onOpen(item.id); }}>
      {src && !hasError ? (
        <img src={src} alt={item.name} width={dims?.width} height={dims?.height} loading={isImmediateImageSrc(src) ? "eager" : "lazy"} decoding={isImmediateImageSrc(src) ? "sync" : "async"} {...{ [OPTIONAL_IMAGE_ATTR]: "" }} onLoad={(e) => { const nw = e.currentTarget.naturalWidth, nh = e.currentTarget.naturalHeight; if (nw > 0 && nh > 0) { const next = recordCachedChatImageDimensions(dimKey, nw, nh); if (next && (dims?.width !== next.width || dims?.height !== next.height)) setCachedDims(next); } }} onError={() => { onInvalidated(item.id, src); setHasError(true); }} />
      ) : (
        <span className="chat-img-skel"><ImageIcon size={16} /><span className="truncate">{hasError ? `重试预览 · ${item.name}` : item.name}</span></span>
      )}
      {showNamePill && src && !hasError ? <span className="chat-img-name-pill truncate" aria-hidden="true">{item.name}</span> : null}
    </button>
  );
});

export function InlineImageStrip({
  targets, directItems, agentKey, deviceId, cwd, onOpenFile, inline = false, fallbackPath = false, cacheScope,
}: {
  targets: string[]; directItems?: readonly InlineDirectImageItem[]; agentKey?: string; deviceId?: string;
  cwd?: string; onOpenFile?: (target: string) => void; inline?: boolean; fallbackPath?: boolean; cacheScope?: string | number;
}) {
  const toast = useToast();
  const [expanded, setExpanded] = useState(false);
  const [resolvedDirectMap, setResolvedDirectMap] = useState<Record<string, string>>({});
  const [invalidatedDirectMap, setInvalidatedDirectMap] = useState<Record<string, string>>({});
  const [openDirectId, setOpenDirectId] = useState<string | null>(null);
  useEffect(() => { setResolvedDirectMap({}); setInvalidatedDirectMap({}); setOpenDirectId(null); }, [cacheScope]);
  const handleDirectResolved = useCallback((id: string, src: string) => {
    setInvalidatedDirectMap((prev) => {
      if (!(id in prev)) return prev;
      const next = { ...prev };
      delete next[id];
      return next;
    });
    setResolvedDirectMap((prev) => (prev[id] === src ? prev : { ...prev, [id]: src }));
  }, []);

  const hasDirect = Boolean(directItems && directItems.length > 0);
  const directSlice = useMemo(() => {
    if (!directItems || directItems.length === 0) {
      return {
        items: [] as InlineDirectImageItem[],
        visibleItems: [] as InlineDirectImageItem[],
        hiddenCount: 0,
        layoutMode: "solo" as const,
        canCollapse: false,
      };
    }
    const deduped: InlineDirectImageItem[] = [];
    const seen = new Set<string>();
    for (const item of directItems) {
      if (!item.id || seen.has(item.id)) continue;
      seen.add(item.id);
      deduped.push(item);
    }
    const total = deduped.length;
    const layoutMode: "solo" | "pair" | "gallery" =
      total <= 1 ? "solo" : total === 2 ? "pair" : "gallery";
    const canCollapse = total > CHAT_IMG_GALLERY_FOLD_LIMIT;
    const visibleItems =
      canCollapse && !expanded ? deduped.slice(0, CHAT_IMG_GALLERY_VISIBLE_WHEN_FOLDED) : deduped;
    return {
      items: deduped,
      visibleItems,
      hiddenCount: Math.max(0, total - visibleItems.length),
      layoutMode,
      canCollapse,
    };
  }, [directItems, expanded]);

  const handleDirectInvalidated = useCallback(
    (id: string, failedSrc: string) => {
      const target = directSlice.items.find((it) => it.id === id);
      target?.onEvictSrc?.(failedSrc);
      setResolvedDirectMap((prev) => {
        if (!(id in prev)) return prev;
        const next = { ...prev };
        delete next[id];
        return next;
      });
      setInvalidatedDirectMap((prev) => (prev[id] === failedSrc ? prev : { ...prev, [id]: failedSrc }));
    },
    [directSlice.items],
  );

  const effectiveDirectSrcOf = useCallback(
    (item: InlineDirectImageItem): string | undefined => {
      const candidate = resolvedDirectMap[item.id] ?? item.src;
      if (!candidate) return undefined;
      if (invalidatedDirectMap[item.id] === candidate) return undefined;
      return candidate;
    },
    [invalidatedDirectMap, resolvedDirectMap],
  );

  const directLightboxItems = useMemo<LightboxItem[]>(() => {
    if (!hasDirect) return [];
    return directSlice.items.map((item) => {
      const mediaUrl = effectiveDirectSrcOf(item);
      return {
        id: item.id,
        name: item.name,
        sizeLabel: item.size ? formatDropBytes(item.size) || undefined : undefined,
        imageSrc: mediaUrl,
        onOpenExternal: mediaUrl ? () => void openFileExternally({ mediaUrl, fileName: item.name, notify: toast }) : undefined,
        onRevealInFolder: mediaUrl ? () => void revealFileInFolder({ mediaUrl, fileName: item.name, notify: toast }) : undefined,
      };
    });
  }, [directSlice.items, effectiveDirectSrcOf, hasDirect, toast]);

  const openDirectIndex = openDirectId
    ? directSlice.items.findIndex((item) => item.id === openDirectId)
    : -1;

  useEffect(() => {
    if (!hasDirect || openDirectIndex < 0) return;
    const active = directSlice.items[openDirectIndex];
    if (!active || effectiveDirectSrcOf(active) || !active.loadSrc) return;
    let alive = true;
    void active
      .loadSrc()
      .then((loaded) => {
        if (alive && loaded) handleDirectResolved(active.id, loaded);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [directSlice.items, effectiveDirectSrcOf, handleDirectResolved, hasDirect, openDirectIndex]);

  const { uniqueTargets, visibleTargets, hiddenCount, layoutMode, canCollapse } = useMemo(
    () => prepareInlineImageStripTargets(targets, expanded),
    [expanded, targets],
  );

  if (hasDirect) {
    const tileCount = directSlice.visibleItems.length + (directSlice.hiddenCount > 0 ? 1 : 0);
    const stripStyle =
      directSlice.layoutMode === "gallery"
        ? ({ "--chat-img-tiles": Math.min(8, Math.max(3, tileCount)) } as CSSProperties)
        : undefined;
    return (
      <>
        <div
          className={`chat-img-strip is-${directSlice.layoutMode}${inline ? " is-inline" : ""}`}
          data-count={directSlice.items.length}
          style={stripStyle}
        >
          {directSlice.visibleItems.map((item) => (
            <DirectInlineImageThumb
              key={`${cacheScope ?? ""}:${item.id}`}
              item={item}
              effectiveSrc={effectiveDirectSrcOf(item)}
              onResolved={handleDirectResolved}
              onInvalidated={handleDirectInvalidated}
              onOpen={(id) => setOpenDirectId(id)}
              showNamePill={directSlice.layoutMode === "gallery"}
            />
          ))}
          {directSlice.hiddenCount > 0 ? (
            <button
              type="button"
              className="chat-img-more"
              title={`展开全部 ${directSlice.items.length} 张图片`}
              onClick={() => setExpanded(true)}
            >
              <span>+{directSlice.hiddenCount} 张</span>
            </button>
          ) : null}
          {directSlice.canCollapse && expanded ? (
            <button
              type="button"
              className="chat-img-collapse"
              onClick={() => setExpanded(false)}
            >
              收起 (共 {directSlice.items.length} 张)
            </button>
          ) : null}
        </div>
        {openDirectIndex >= 0 ? (
          <PocketLightbox
            items={directLightboxItems}
            index={openDirectIndex}
            onIndexChange={(next) => setOpenDirectId(directSlice.items[next]?.id ?? null)}
            onClose={() => setOpenDirectId(null)}
          />
        ) : null}
      </>
    );
  }

  if (uniqueTargets.length === 0) return null;
  const tileCount = visibleTargets.length + (hiddenCount > 0 ? 1 : 0);
  const stripStyle =
    layoutMode === "gallery"
      ? ({ "--chat-img-tiles": Math.min(8, Math.max(3, tileCount)) } as CSSProperties)
      : undefined;

  return (
    <div
      className={`chat-img-strip is-${layoutMode}${inline ? " is-inline" : ""}`}
      data-count={uniqueTargets.length}
      style={stripStyle}
    >
      {visibleTargets.map((target) => (
        <ChatInlineImageThumb
          key={target}
          target={target}
          agentKey={agentKey}
          deviceId={deviceId}
          cwd={cwd}
          onOpenFile={onOpenFile}
          fallbackPath={fallbackPath}
          showNamePill={layoutMode === "gallery"}
        />
      ))}
      {hiddenCount > 0 ? (
        <button
          type="button"
          className="chat-img-more"
          title={`展开全部 ${uniqueTargets.length} 张图片`}
          onClick={() => setExpanded(true)}
        >
          <span>+{hiddenCount} 张</span>
        </button>
      ) : null}
      {canCollapse && expanded ? (
        <button
          type="button"
          className="chat-img-collapse"
          onClick={() => setExpanded(false)}
        >
          收起 (共 {uniqueTargets.length} 张)
        </button>
      ) : null}
    </div>
  );
}

function formatVideoDuration(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return "";
  const total = Math.round(sec);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  return `${m}:${String(s).padStart(2, "0")}`;
}

function resolveLocalVideoUrl(target: string, cwd?: string): string | null {
  const clean = normalizeFileUriPath(target);
  if (!clean) return null;
  const viaNative = native.localFileStreamUrl(clean, cwd);
  if (viaNative) return viaNative;
  const params = new URLSearchParams({ path: clean });
  if (cwd?.trim()) params.set("cwd", cwd.trim());
  return `pocket-local://localhost/file?${params.toString()}`;
}

function parsePocketLocalTarget(raw: string | null | undefined): { path: string; cwd?: string } | null {
  if (!raw || (!raw.startsWith("pocket-local://") && !raw.startsWith("http://pocket-local.localhost/"))) {
    return null;
  }
  try {
    const u = new URL(raw);
    const p = normalizeFileUriPath(u.searchParams.get("path") ?? "");
    if (!p) return null;
    const cwd = u.searchParams.get("cwd")?.trim() || undefined;
    return { path: p, ...(cwd ? { cwd } : {}) };
  } catch {
    return null;
  }
}

interface InlineVideoProps {
  target: string;
  name?: string;
  previewUrl?: string;
  sizeBytes?: number;
  agentKey?: string;
  deviceId?: string;
  cwd?: string;
  onOpenFile?: (target: string) => void;
  uploading?: boolean;
  uploadPct?: number;
}

export const ChatInlineVideoCard = memo(function ChatInlineVideoCard(props: InlineVideoProps) {
  const localId = useLocalHostDeviceId();
  const isLocal = Boolean(props.deviceId && localId && props.deviceId === localId);
  const scope = useInlineVideoScope(props, isLocal);
  return <InlineVideoSurface key={scope} {...props} localHostId={localId} posterCacheKey={scope} isLocal={isLocal} />;
});

function InlineVideoSurface({
  isLocal,
  localHostId,
  posterCacheKey,
  target,
  name: nameProp,
  previewUrl,
  sizeBytes,
  agentKey,
  deviceId,
  cwd,
  onOpenFile,
  uploading = false,
  uploadPct,
}: InlineVideoProps & { isLocal: boolean; localHostId: string | null; posterCacheKey: string }) {
  const toast = useToast();
  const revealShort = revealInFolderShortLabel(detectPlatform());
  const hasIO = typeof IntersectionObserver !== "undefined";
  const rawLocalUrl = useMemo(
    () => (previewUrl ? previewUrl : isLocal ? resolveLocalVideoUrl(target, cwd) : null),
    [cwd, isLocal, previewUrl, target],
  );
  const slotIdRef = useRef(`ivid:${posterCacheKey}`);
  const [durationSec, setDurationSec] = useState<number | null>(null);
  const [dimensions, setDimensions] = useState<string | null>(null);
  const [posterReady, setPosterReady] = useState(false);
  const [capturedPoster, setCapturedPoster] = useState<string | null>(() => getCachedInlineVideoPoster(posterCacheKey));
  const knownMissing = isLocal && !previewUrl && isChatImageKnownMissing(target, cwd);
  // In live browser / WebKit2GTK runtimes (`hasIO`), gate `<video>` mounting strictly behind
  // persistent viewport visibility so off-screen local videos never spawn GStreamer/AVPlayer pipelines.
  // In SSR tests without `IntersectionObserver`, preserve immediate local `<video>` markup.
  const [visible, setVisible] = useState(!hasIO && Boolean(rawLocalUrl) && !knownMissing);
  const [docVisible, setDocVisible] = useState(
    () => typeof document === "undefined" || document.visibilityState === "visible",
  );
  const [pressurePaused, setPressurePaused] = useState(false);
  const [slotGranted, setSlotGranted] = useState(!hasIO);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);

  const parsedLocalTarget = useMemo(() => parsePocketLocalTarget(rawLocalUrl), [rawLocalUrl]);
  const localPathForLoopback = parsedLocalTarget?.path ?? (isLocal && !previewUrl ? normalizeFileUriPath(target) : null);
  const localCwdForLoopback = parsedLocalTarget?.cwd ?? cwd;
  const needsLoopbackRegistration = Boolean(native.available() && !knownMissing && localPathForLoopback);

  // Track document visibility and hard memory pressure so hidden/pressured panes release media pipelines.
  useEffect(() => {
    if (!hasIO || typeof window === "undefined" || typeof document === "undefined") return;
    const onVis = () => setDocVisible(document.visibilityState === "visible");
    const onPressure = (ev: Event) => {
      const payload = (ev as CustomEvent<{ level?: string }>).detail;
      if (payload?.level === "hard") {
        setPressurePaused(true);
      }
    };
    const onPressureClear = () => setPressurePaused(false);
    document.addEventListener("visibilitychange", onVis);
    window.addEventListener("pocket:memory-pressure", onPressure);
    window.addEventListener("pocket:memory-pressure-clear", onPressureClear);
    return () => {
      document.removeEventListener("visibilitychange", onVis);
      window.removeEventListener("pocket:memory-pressure", onPressure);
      window.removeEventListener("pocket:memory-pressure-clear", onPressureClear);
    };
  }, [hasIO]);

  // Persistent IntersectionObserver (both enter AND exit) for local & remote videos:
  // scrolling past a card tears down its `<video>` element while keeping captured poster + metadata.
  useEffect(() => {
    if (!hasIO || knownMissing || !cardRef.current) return;
    const el = cardRef.current;
    const obs = new IntersectionObserver(
      (entries) => {
        const entry = entries[entries.length - 1];
        if (!entry) return;
        const intersecting = Boolean(entry.isIntersecting);
        setVisible(intersecting);
        if (intersecting) setPressurePaused(false);
      },
      { rootMargin: INLINE_VIDEO_INTERSECT_ROOT_MARGIN },
    );
    obs.observe(el);
    return () => obs.disconnect();
  }, [hasIO, knownMissing]);

  const { src, ticketSize, loopbackSettled, localMissing, status, onError } = useInlineVideoSource({
    target, deviceId, agentKey, previewUrl, rawLocalUrl, knownMissing,
    localPath: needsLoopbackRegistration && typeof document !== "undefined" ? localPathForLoopback : null,
    localCwd: localCwdForLoopback,
    requested: visible || lightboxOpen || (!hasIO && needsLoopbackRegistration),
  });
  useEffect(() => {
    if (localMissing) markChatImageMissing(target, cwd);
  }, [localMissing, target, cwd]);

  const hasLoopbackPending = Boolean(hasIO && needsLoopbackRegistration && !loopbackSettled);
  const wantsVideoSlot = Boolean(
    hasIO && status !== "gone" && Boolean(src) && visible && docVisible && !pressurePaused && !hasLoopbackPending,
  );

  // Acquire a bounded active-pipeline slot only while actually eligible to mount `<video>`.
  useEffect(() => {
    if (!hasIO) {
      setSlotGranted(true);
      return;
    }
    const id = slotIdRef.current;
    if (!wantsVideoSlot) {
      inlineVideoSlotPool.release(id);
      setSlotGranted(false);
      return;
    }
    inlineVideoSlotPool.acquire(id, () => {
      setSlotGranted(false);
    });
    setSlotGranted(true);
    return () => {
      inlineVideoSlotPool.release(id);
    };
  }, [hasIO, wantsVideoSlot]);

  const shouldMountVideo = resolveInlineVideoMountDecision({
    hasIntersectionObserver: hasIO,
    isInViewport: visible,
    isDocumentVisible: docVisible,
    memoryPressureHard: pressurePaused,
    hasLoopbackPending,
    slotGranted,
    statusGone: status === "gone",
    hasSrc: Boolean(src),
  });
  const activeVideoSrc = shouldMountVideo ? src : null;

  // Deterministic media pipeline teardown (GStreamer / libavcodec / NVIDIA EGL on Linux WebKit2GTK,
  // AVPlayer on macOS WKWebView): pause + strip `src` + `load()` on every unmount, off-screen exit,
  // hard memory-pressure eviction, or src switch (Issue #51).
  useEffect(() => {
    const el = videoRef.current;
    return () => {
      if (el) releaseMediaElement(el);
    };
  }, [activeVideoSrc]);

  const capturePosterFrame = useCallback(
    (v: HTMLVideoElement) => {
      if (capturedPoster || v.videoWidth <= 0 || v.videoHeight <= 0 || typeof document === "undefined") return;
      try {
        const scale = Math.min(1, INLINE_VIDEO_POSTER_MAX_PX / Math.max(v.videoWidth, v.videoHeight));
        const w = Math.max(1, Math.round(v.videoWidth * scale));
        const h = Math.max(1, Math.round(v.videoHeight * scale));
        const canvas = document.createElement("canvas");
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext("2d");
        if (!ctx) return;
        ctx.drawImage(v, 0, 0, w, h);
        const dataUrl = canvas.toDataURL("image/jpeg", INLINE_VIDEO_POSTER_JPEG_QUALITY);
        if (dataUrl && dataUrl.startsWith("data:image/")) {
          setCachedInlineVideoPoster(posterCacheKey, dataUrl);
          setCapturedPoster(dataUrl);
        }
      } catch {
        // Cross-origin or tainted video streams cannot be drawn to canvas; fall back cleanly.
      }
    },
    [capturedPoster, posterCacheKey],
  );
  const cleanDisplayTarget = normalizeFileUriPath(target);
  const fullPath = resolveDisplayFullPath({ path: cleanDisplayTarget, agentCwd: cwd }) || cleanDisplayTarget;
  const displayName = nameProp || cleanDisplayTarget.split(/[\\/]/).filter(Boolean).pop() || cleanDisplayTarget;
  const extBadge = kindBadge(displayName) || "VIDEO";
  const effectiveSize = ticketSize ?? sizeBytes ?? 0;
  const sizeLabel = formatDropBytes(effectiveSize);
  const durLabel = durationSec !== null ? formatVideoDuration(durationSec) : "";
  const topPill = [durLabel || extBadge, sizeLabel].filter(Boolean).join(" · ");
  const metaBadge = [extBadge, durLabel, sizeLabel].filter(Boolean).join(" · ");
  const clampedPct =
    typeof uploadPct === "number" && Number.isFinite(uploadPct) ? Math.max(0, Math.min(100, Math.round(uploadPct))) : null;
  const canOpenTab = Boolean(onOpenFile && !uploading && (target.includes("/") || target.includes("\\") || !previewUrl));
  const handleOpenExternal = useCallback(() => {
    void openFileExternally({ path: cleanDisplayTarget, agentCwd: cwd, deviceId, agentKey, localHostId, mediaUrl: src, fileName: displayName, notify: toast });
  }, [agentKey, cleanDisplayTarget, cwd, deviceId, displayName, localHostId, src, toast]);
  const handleRevealInFolder = useCallback(() => {
    void revealFileInFolder({ path: cleanDisplayTarget, agentCwd: cwd, deviceId, agentKey, localHostId, mediaUrl: src, fileName: displayName, notify: toast });
  }, [agentKey, cleanDisplayTarget, cwd, deviceId, displayName, localHostId, src, toast]);

  const lightboxItems = useMemo<LightboxItem[]>(
    () =>
      src
        ? [
            {
              id: `chat-vid:${target}`,
              name: displayName,
              fullPath,
              sizeLabel: [durLabel, dimensions, sizeLabel].filter(Boolean).join(" · ") || undefined,
              icon: <Film size={14} />,
              onOpenInTab: canOpenTab ? () => { setLightboxOpen(false); onOpenFile?.(target); } : undefined,
              onOpenExternal: handleOpenExternal,
              onRevealInFolder: handleRevealInFolder,
              content: (
                <div className="chat-video-lightbox-stage">
                  <PocketVideoPlayer src={src} title={displayName} autoPlay onOpenExternal={handleOpenExternal} onRevealInFolder={handleRevealInFolder} revealLabel={revealShort} />
                </div>
              ),
            },
          ]
        : [],
    [canOpenTab, dimensions, displayName, durLabel, fullPath, handleOpenExternal, handleRevealInFolder, onOpenFile, revealShort, sizeLabel, src, target],
  );

  if (status === "gone" || (!rawLocalUrl && !agentKey)) {
    const playableFallback = status !== "gone" && src;
    const handleFallbackClick = () => {
      if (playableFallback) {
        setLightboxOpen(true);
        return;
      }
      if (canOpenTab) onOpenFile?.(target);
      else handleOpenExternal();
    };
    return (
      <>
        <span className="chat-video-fallback-wrap">
          <button
            type="button"
            className="chat-video-fallback"
            title={playableFallback ? `预览视频 ${fullPath}` : `打开视频 ${fullPath}`}
            onClick={handleFallbackClick}
          >
            <span className="chat-video-icon" aria-hidden="true">
              <Film size={14} />
            </span>
            <span className="chat-video-name truncate">{displayName}</span>
            {metaBadge ? <span className="chat-video-badge num">{metaBadge}</span> : null}
          </button>
          <button type="button" className="chat-video-mini-btn is-surface" data-testid="chat-video-open-external-btn" aria-label={`外部打开 ${displayName}`} title={`外部打开（${fullPath}）`} onClick={handleOpenExternal}>
            <ExternalLink size={12} />
          </button>
          <button type="button" className="chat-video-mini-btn is-surface" data-testid="chat-video-reveal-finder-btn" aria-label={`${revealShort} ${displayName}`} title={`${revealShort}（${fullPath}）`} onClick={handleRevealInFolder}>
            <FolderOpen size={12} />
          </button>
        </span>
        {lightboxOpen && lightboxItems.length > 0 ? (
          <PocketLightbox
            items={lightboxItems}
            index={0}
            onIndexChange={() => {}}
            onClose={() => setLightboxOpen(false)}
          />
        ) : null}
      </>
    );
  }

  return (
    <div ref={cardRef} className="chat-video-card" data-video-target={target}>
      <div className={`chat-video-stage${posterReady || capturedPoster ? " is-ready" : ""}`}>
        {activeVideoSrc ? (
          <video
            ref={videoRef}
            className="chat-video-el"
            src={activeVideoSrc}
            controls
            muted
            playsInline
            preload="metadata"
            aria-label={displayName}
            {...(!previewUrl ? { [OPTIONAL_IMAGE_ATTR]: "" } : {})}
            onLoadedMetadata={(e) => {
              const v = e.currentTarget;
              if (Number.isFinite(v.duration) && v.duration > 0) {
                setDurationSec(v.duration);
                if (v.currentTime === 0 && v.duration > 0.1) {
                  try {
                    v.currentTime = Math.min(0.1, v.duration * 0.05);
                  } catch {
                    // ignore seek failures on non-seekable streams
                  }
                }
              }
              if (v.videoWidth > 0 && v.videoHeight > 0) setDimensions(`${v.videoWidth}×${v.videoHeight}`);
            }}
            onLoadedData={(e) => {
              setPosterReady(true);
              capturePosterFrame(e.currentTarget);
            }}
            onSeeked={(e) => {
              capturePosterFrame(e.currentTarget);
            }}
            onError={e => {
              if (videoRef.current === e.currentTarget && loopbackSettled) onError();
            }}
          />
        ) : capturedPoster ? (
          <img className="chat-video-el" src={capturedPoster} alt={displayName} />
        ) : (
          <div className="chat-video-loading">
            <Film size={18} />
            <span className="truncate">{visible ? "正在准备视频预览…" : displayName}</span>
          </div>
        )}
        <div className="chat-video-scrim" aria-hidden="true" />
        {topPill ? <span className="chat-video-pill num">{topPill}</span> : null}
        {src || canOpenTab ? (
          <button
            type="button"
            className="chat-video-play-hit"
            aria-label={`放大播放 ${displayName}`}
            title={src ? `点击播放 ${fullPath}` : `打开视频 ${fullPath}`}
            onClick={() => (src ? setLightboxOpen(true) : onOpenFile?.(target))}
          >
            <span className="chat-video-play-btn" aria-hidden="true">
              <Play size={18} fill="currentColor" />
            </span>
          </button>
        ) : null}
        <div className="chat-video-overlay-foot">
          <span className="chat-video-overlay-name truncate" title={fullPath}>
            {displayName}
          </span>
          {uploading && clampedPct !== null ? (
            <span className="chat-video-upload-pill num">{clampedPct}%</span>
          ) : (
            <span className="chat-video-mini-actions">
              <button type="button" className="chat-video-mini-btn" data-testid="chat-video-open-external-btn" aria-label={`外部打开 ${displayName}`} title={`外部打开（${fullPath}）`} onClick={(e) => { e.stopPropagation(); handleOpenExternal(); }}>
                <ExternalLink size={12} />
              </button>
              <button type="button" className="chat-video-mini-btn" data-testid="chat-video-reveal-finder-btn" aria-label={`${revealShort} ${displayName}`} title={`${revealShort}（${fullPath}）`} onClick={(e) => { e.stopPropagation(); handleRevealInFolder(); }}>
                <FolderOpen size={12} />
              </button>
              <span className="chat-video-overlay-expand" aria-hidden="true">
                <Maximize2 size={12} />
              </span>
            </span>
          )}
        </div>
        {uploading && clampedPct !== null ? (
          <span className="chat-video-progress" aria-hidden="true">
            <span className="chat-video-progress-fill" style={{ width: `${clampedPct}%` }} />
          </span>
        ) : null}
      </div>
      {lightboxOpen && lightboxItems.length > 0 ? (
        <PocketLightbox
          items={lightboxItems}
          index={0}
          onIndexChange={() => {}}
          onClose={() => setLightboxOpen(false)}
        />
      ) : null}
    </div>
  );
}

export function InlineVideoStrip({
  targets,
  agentKey,
  deviceId,
  cwd,
  onOpenFile,
  inline = false,
}: {
  targets: string[];
  agentKey?: string;
  deviceId?: string;
  cwd?: string;
  onOpenFile?: (target: string) => void;
  inline?: boolean;
}) {
  if (targets.length === 0) return null;
  return (
    <div className={`chat-video-strip${inline ? " is-inline" : ""}`}>
      {targets.map((target, idx) => (
        <ChatInlineVideoCard
          key={`${target}-${idx}`}
          target={target}
          agentKey={agentKey}
          deviceId={deviceId}
          cwd={cwd}
          onOpenFile={onOpenFile}
        />
      ))}
    </div>
  );
}

function friendlyStepLabel(name: string, step?: ToolStep): string {
  if (isManagedTask(name)) return step ? classifyToolStepAction(step).verb : "管理后台任务";
  const projected = formatProjectedToolStepLabel(name, step);
  if (projected) return projected;
  const n = name.trim().toLowerCase();
  if (/^(bash|shell|exec|run_command|command|command_status|send_command_input|terminal)$/.test(n)) return "执行命令";
  if (/^(read|read_file|view_file|view_file_outline|view_code_item|list_dir|files\.read|files\.list|cat)$/.test(n)) return "读取文件";
  if (/^(write|write_file|create_file)$/.test(n)) return "创建文件";
  if (/^(edit|edit_file|multiedit|apply_patch|replace_file_content|multi_replace_file_content)$/.test(n)) return "修改代码";
  if (/^(grep|glob|search|grep_search|find_by_name|ripgrep|rg|find)$/.test(n)) return "搜索代码";
  if (/^(webfetch|websearch|search_web|read_url_content|fetch)$/.test(n)) return "浏览网页";
  if (/^(task|agent|invoke_subagent|send_message|spawn_agent|subagent)$/.test(n)) return "子任务";
  if (/^todo_?write$/.test(n)) return "更新清单";
  if (isQuestionToolName(n)) return "向你确认";
  return name;
}

function CategoryIcon({ cat }: { cat: ToolCategory }) {
  switch (cat) {
    case "read":
      return <FileText size={12} />;
    case "edit":
      return <FileEdit size={12} />;
    case "run":
      return <Terminal size={12} />;
    case "search":
      return <Search size={12} />;
    case "web":
      return <Globe size={12} />;
    case "agent":
      return <Bot size={12} />;
    default:
      return <Wrench size={12} />;
  }
}

function IoBlock({ title, content, error }: { title: string; content: string; error?: boolean }) {
  const [full, setFull] = useState(false);
  const clipped = !full && content.length > IO_PREVIEW_LIMIT;
  const shown = clipped ? `${content.slice(0, IO_PREVIEW_LIMIT)}\n…（已截断，共 ${content.length.toLocaleString()} 字符）` : content;
  return (
    <div className="act-io-box">
      <div className={`act-io-head${error ? " error" : ""}`}>
        <span>{title}</span>
        {clipped || full ? (
          <button type="button" className="act-io-more" onClick={() => setFull((v) => !v)}>
            {full ? "收起长输出" : "显示完整输出"}
          </button>
        ) : null}
      </div>
      <pre>{shown}</pre>
    </div>
  );
}

function extractTargetFromLine(line: string): string | null {
  const cleaned = line
    .trim()
    .replace(/^\[(?:Image|File|Attachment)\s*#?\d*\]\s*/i, "")
    .replace(/^@/, "")
    .replace(/^["'`<]+|["'`>]+$/g, "");
  if (looksLikeClickableFilePath(cleaned)) return cleaned;
  // Trailing attached paths (e.g. `/Users/me/Downloads/新录音 (1).txt`) may contain spaces,
  // but must never swallow prose after a path (e.g. `/path/image-10.png？这里面...`).
  if (isAttachedPathLine(cleaned)) {
    return cleaned;
  }
  const tokens = line.trim().split(/\s+/);
  for (const raw of tokens) {
    const t = raw.replace(/^@/, "").replace(/^["'`(<]+|["'`>),.;]+$/g, "");
    if (looksLikeClickableFilePath(t)) return t;
  }
  return null;
}

/** Quiet isolated elapsed-seconds indicator for active streaming thinking rows (0 parent re-renders). */
const StreamingElapsed = memo(function StreamingElapsed({ since }: { since?: number | null }) {
  const [fallback] = useState(Date.now);
  const [now, setNow] = useState(Date.now);
  useEffect(() => subscribeSecondTick(setNow), []);
  const sec = Math.floor((now - (since || fallback)) / 1000);
  if (sec < 1) return null;
  const label = sec >= 60 ? `${Math.floor(sec / 60)}m ${sec % 60}s` : `${sec}s`;
  return <span className="chat-stream-elapsed mono">{label}</span>;
});

/** Isolated uncapped-Hz leaf for expanded live thinking text rendered as compact incremental Markdown. */
const StreamingThinkingDetail = memo(function StreamingThinkingDetail({
  text,
  streaming,
  animateFromStart = false,
  instant = false,
  streamKey,
  onOpenFile,
}: {
  text: string;
  streaming: boolean;
  animateFromStart?: boolean;
  instant?: boolean;
  streamKey?: string;
  onOpenFile?: (target: string) => void;
}) {
  const { displayedText, isAnimating } = useSmoothStreamText(text, streaming, {
    instant,
    animateFromStart,
    allowDrainAfterStop: animateFromStart,
    targetLagMs: animateFromStart ? 200 : undefined,
    streamKey,
  });
  const normalizedText = useMemo(() => normalizeReasoningText(displayedText), [displayedText]);
  const showCaret = streaming || isAnimating;

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const pinnedBottomRef = useRef(true);
  const prevLenRef = useRef(normalizedText.length);
  const [fadeEdges, setFadeEdges] = useState<{ top: boolean; bottom: boolean }>({ top: false, bottom: false });

  const syncFadeEdges = useCallback((el: HTMLDivElement | null) => {
    if (!el) return;
    const top = el.scrollTop > 8;
    const bottom = el.scrollHeight - el.scrollTop - el.clientHeight > 12;
    setFadeEdges((prev) => (prev.top === top && prev.bottom === bottom ? prev : { top, bottom }));
  }, []);

  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    pinnedBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 28;
    syncFadeEdges(el);
  }, [syncFadeEdges]);

  const activeReveal = streaming || isAnimating;
  useEffect(() => {
    const prevLen = prevLenRef.current;
    prevLenRef.current = normalizedText.length;
    const el = scrollRef.current;
    if (!el) return;
    if (activeReveal && pinnedBottomRef.current && normalizedText.length > prevLen && el.scrollHeight > el.clientHeight) {
      el.scrollTop = el.scrollHeight;
    }
    syncFadeEdges(el);
  }, [activeReveal, normalizedText.length, syncFadeEdges]);

  return (
    <div
      ref={scrollRef}
      className={`t3-thought-detail${showCaret ? " is-streaming" : ""}${fadeEdges.top ? " has-fade-top" : ""}${fadeEdges.bottom ? " has-fade-bottom" : ""}`}
      data-streaming={showCaret ? "true" : undefined}
      onScroll={handleScroll}
    >
      <RichMarkdown text={normalizedText} streaming={showCaret} settleTail onOpenFile={onOpenFile} />
      {showCaret ? <span className="chat-stream-caret" aria-hidden="true" /> : null}
    </div>
  );
});

/** Isolated leaf for single-line live streaming thinking preview when collapsed. */
const StreamingThinkingPreview = memo(function StreamingThinkingPreview({
  text,
  streaming,
  animateFromStart = false,
  instant = false,
  streamKey,
}: {
  text: string;
  streaming: boolean;
  animateFromStart?: boolean;
  instant?: boolean;
  streamKey?: string;
}) {
  const rawPreview = useMemo(() => {
    const extracted = extractThinkingPreview(text, streaming);
    return sanitizeThinkingPreviewText(extracted) || sanitizeThinkingPreviewText(text);
  }, [streaming, text]);
  const { displayedText, isAnimating } = useSmoothStreamText(rawPreview, streaming, {
    instant,
    animateFromStart,
    allowDrainAfterStop: animateFromStart,
    targetLagMs: animateFromStart ? 180 : undefined,
    streamKey,
  });
  if (!displayedText) return <span className="t3-work-preview" />;
  const showStreaming = streaming || isAnimating;
  return (
    <span className={`t3-work-preview truncate${showStreaming ? " is-streaming" : ""}`}>
      {displayedText}
    </span>
  );
});

/** Standalone thinking block matching clean borderless WorkLog style with live SSE streaming & sticky toggle state. */
const ThinkingRowItem = memo(function ThinkingRowItem({
  turnStartedAt, row,
  isLive = false,
  turnActive = true,
  animateFromStart = false,
  isVisible = true,
  scopeKey,
  streamKey,
  agentKey,
  onOpenFile,
}: {
  turnStartedAt?: number | null;
  row: Extract<ChatRow, { kind: "thinking" }>;
  isLive?: boolean;
  turnActive?: boolean;
  animateFromStart?: boolean;
  isVisible?: boolean;
  scopeKey?: string;
  streamKey?: string;
  agentKey?: string;
  onOpenFile?: (target: string) => void;
}) {
  const streaming = Boolean(turnActive && (row.streaming || isLive));
  const toggleCtrl = usePersistentTraceOpen({
    scopeKey: scopeKey || agentKey,
    blockKind: "thinking",
    blockId: row.id,
    surface: "agent_chat",
    mode: "thinking",
    defaultInitialOpen: Boolean(row.defaultOpen),
    resolveAutoNext: (prev, userToggled) => (userToggled ? prev : Boolean(row.defaultOpen)),
  });
  const open = toggleCtrl.open;
  const initialOpenRef = useRef(open);
  const everOpenedRef = useRef(open);
  if (open) everOpenedRef.current = true;
  const previewAnimateFromStart = Boolean(animateFromStart) && !everOpenedRef.current;
  const detailAnimateFromStart = Boolean(animateFromStart) && (streaming || initialOpenRef.current);
  return (
    <div
      className={`t3-work-block t3-thinking-block${open ? " open" : ""}${streaming ? " is-streaming" : ""}`}
      data-chat-pos={row.pos} data-event-id={row.id}
      data-thinking-streaming={streaming ? "true" : undefined}
    >
      <button
        type="button"
        className={`t3-work-row${streaming ? " is-streaming" : ""}`}
        aria-expanded={open}
        onKeyDown={toggleCtrl.onKeyDown}
        onClick={(e) => { toggleCtrl.toggle(e); }}
      >
        <span className={`t3-work-ic thinking${streaming ? " is-streaming" : ""}`}>
          <Brain size={12} />
        </span>
        <span className={`t3-work-title${streaming ? " is-streaming" : ""}`}>
          {streaming ? "思考中…" : "思考过程"}
        </span>
        {streaming ? <span className="chat-stream-dot" aria-hidden="true" /> : null}
        {streaming ? <StreamingElapsed since={turnStartedAt} /> : null}
        {!open ? (
          <StreamingThinkingPreview
            text={row.text}
            streaming={streaming}
            animateFromStart={previewAnimateFromStart}
            instant={!isVisible}
            streamKey={streamKey ? `${streamKey}:preview` : undefined}
          />
        ) : (
          <span className="t3-work-preview" />
        )}
        <ChevronRight size={13} className={`act-chev t3-work-chev${open ? " open" : ""}`} />
      </button>
      {open ? (
        <StreamingThinkingDetail
          text={row.text}
          streaming={streaming}
          animateFromStart={detailAnimateFromStart}
          instant={!isVisible}
          streamKey={streamKey ? `${streamKey}:detail` : undefined}
          onOpenFile={onOpenFile}
        />
      ) : null}
    </div>
  );
});

/** Expandable thinking entry inside an ActivityGroup with live uncapped-Hz streaming & sticky user expand state. */
const InlineThinkingEntry = memo(function InlineThinkingEntry({
  turnStartedAt, entryId,
  scopeKey,
  agentKey,
  text,
  streaming = false,
  animateFromStart = false,
  isVisible = true,
  streamKey,
  labelSuffix,
  onOpenFile,
}: {
  turnStartedAt?: number | null;
  entryId?: string;
  scopeKey?: string;
  agentKey?: string;
  text: string;
  streaming?: boolean;
  animateFromStart?: boolean;
  isVisible?: boolean;
  streamKey?: string;
  labelSuffix?: string;
  onOpenFile?: (target: string) => void;
}) {
  const promotedFallback = useMemo(
    () => (entryId ? { blockKind: "thinking" as const, blockIds: [entryId] } : undefined),
    [entryId],
  );
  const toggleCtrl = usePersistentTraceOpen({
    scopeKey: scopeKey || agentKey,
    blockKind: "inline_thinking",
    blockId: entryId,
    fallbackLookup: promotedFallback,
    surface: "agent_chat",
    mode: "thinking",
    defaultInitialOpen: false,
    resolveAutoNext: (prev) => prev,
  });
  const open = toggleCtrl.open;
  const initialOpenRef = useRef(open);
  const everOpenedRef = useRef(open);
  if (open) everOpenedRef.current = true;
  const previewAnimateFromStart = Boolean(animateFromStart) && !everOpenedRef.current;
  const detailAnimateFromStart = Boolean(animateFromStart) && (streaming || initialOpenRef.current);
  return (
    <div
      className={`t3-inline-think-block${open ? " open" : ""}${streaming ? " is-streaming" : ""}`}
      data-thinking-streaming={streaming ? "true" : undefined}
    >
      <button
        type="button"
        className={`t3-inline-think-row${streaming ? " is-streaming" : ""}`}
        aria-expanded={open}
        onKeyDown={toggleCtrl.onKeyDown}
        onClick={(e) => { toggleCtrl.toggle(e); }}
      >
        <span className={`t3-inline-think-ic${streaming ? " is-streaming" : ""}`}>
          <Brain size={12} />
        </span>
        <span className={`t3-inline-think-title${streaming ? " is-streaming" : ""}`}>
          {streaming ? "思考中…" : `思考过程${labelSuffix ?? ""}`}
        </span>
        {streaming ? <span className="chat-stream-dot" aria-hidden="true" /> : null}
        {streaming ? <StreamingElapsed since={turnStartedAt} /> : null}
        {!open ? (
          <StreamingThinkingPreview
            text={text}
            streaming={streaming}
            animateFromStart={previewAnimateFromStart}
            instant={!isVisible}
            streamKey={streamKey ? `${streamKey}:preview` : undefined}
          />
        ) : (
          <span className="t3-work-preview" />
        )}
        <ChevronRight size={12} className={`act-chev t3-work-chev${open ? " open" : ""}`} />
      </button>
      {open ? (
        <StreamingThinkingDetail
          text={text}
          streaming={streaming}
          animateFromStart={detailAnimateFromStart}
          instant={!isVisible}
          streamKey={streamKey ? `${streamKey}:detail` : undefined}
          onOpenFile={onOpenFile}
        />
      ) : null}
    </div>
  );
});

/** Compact 1-line collapsible TodoWrite checklist (default collapsed so inline steps never hijack the chat stream). */
const TodoChecklistCard = memo(function TodoChecklistCard({ items }: { items: ParsedTodoEntry[] }) {
  const [open, setOpen] = useState(false);
  if (!items.length) return null;
  const doneCount = items.filter((i) => i.done).length;
  const allDone = doneCount === items.length;
  const activeEntry = items.find((i) => i.active) ?? items.find((i) => !i.done) ?? null;
  const summaryText = allDone ? "全部已完成" : (activeEntry?.text ?? "");
  return (
    <div className={`chat-todo-card${open ? " is-open" : ""}`} role="region" aria-label="任务清单">
      <button
        type="button"
        className="chat-todo-head"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <ListChecks size={13} />
        <span className="chat-todo-count">任务 {doneCount}/{items.length}</span>
        {summaryText ? <span className="chat-todo-summary truncate">{summaryText}</span> : null}
        <ChevronRight size={13} className={`chat-todo-chev${open ? " is-open" : ""}`} />
      </button>
      {open ? (
        <div className="chat-todo-list">
          {items.slice(0, 12).map((item, idx) => (
            <div key={`${idx}-${item.text.slice(0, 20)}`} className={`chat-todo-row${item.done ? " done" : item.active ? " active" : ""}`}>
              <span className="chat-todo-dot" aria-hidden="true" />
              <span className="chat-todo-text">{item.text}</span>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
});

const ToolStepItem = memo(function ToolStepItem({
  step,
  sub,
  agentKey,
  deviceId,
  cwd,
  activeQuestionCallId,
  turnActive = true,
  projectedQuestion,
  projectedStatus,
  onOpenSub,
  onOpenSubAside,
  onOpenFile,
  standalone = false,
  pos,
}: {
  step: ToolStep;
  sub?: SubSession;
  agentKey?: string;
  deviceId?: string;
  cwd?: string;
  activeQuestionCallId?: string | null;
  turnActive?: boolean;
  projectedQuestion?: ProjectedInteractiveQuestionItem;
  projectedStatus?: ProjectedStatusUpdateItem;
  onOpenSub?: (sub: SubSession) => void;
  onOpenSubAside?: (sub: SubSession) => void;
  onOpenFile?: (target: string) => void;
  standalone?: boolean;
  pos?: string;
}) {
  const [open, setOpen] = useState(false);
  const [showOtherOptions, setShowOtherOptions] = useState(false);
  const stepRunning = Boolean(step.running && turnActive);

  const formattedInput = useMemo(() => (open ? prettyMaybeJson(step.input) : ""), [open, step.input]);
  const formattedOutput = useMemo(() => (open && step.result ? prettyMaybeJson(step.result.output) : ""), [open, step.result]);
  const diffLines = useMemo(() => extractInlineEditDiff(step), [step]);
  const todoItems = useMemo(() => {
    const fromProjected = toTodoChecklistEntries(projectedStatus);
    if (fromProjected.length > 0) return fromProjected;
    return /^todo_?write$/i.test(step.name.trim()) ? extractTodoEntries(step.input) : [];
  }, [projectedStatus, step.input, step.name]);
  const questionItems = useMemo(
    () => projectedQuestion?.questions ?? (isQuestionToolName(step.name) ? parseAskQuestionInput(step.input).questions : []),
    [projectedQuestion, step.input, step.name],
  );
  const questionAnswers = useMemo(
    () => projectedQuestion?.answers ?? (questionItems.length > 0 && step.result ? extractAskQuestionAnswers(step.result.output, questionItems) : []),
    [projectedQuestion, questionItems, step.result],
  );
  const questionAnswerSummary = useMemo(
    () => projectedQuestion?.answerSummary ?? (questionItems.length > 0 && step.result ? summarizeAskQuestionAnswer(step.result.output, questionItems, 72) : ""),
    [projectedQuestion, questionItems, step.result],
  );
  const isQuestionAnswered = projectedQuestion ? projectedQuestion.answered : questionItems.length > 0 && Boolean(step.result);
  const isActiveDeckQuestion = Boolean(
    !isQuestionAnswered && activeQuestionCallId && step.callId && activeQuestionCallId === step.callId,
  );
  const previewText = isQuestionAnswered && questionAnswerSummary
    ? `已选：${questionAnswerSummary}`
    : formatProjectedToolStepPreview(step);
  const fileTarget = useMemo(() => {
    if (!onOpenFile || (step.category !== "read" && step.category !== "edit")) return null;
    const full = toolInputFilePath(step.input);
    if (full && looksLikeClickableFilePath(full)) return full;
    if (full && /^(?:\/|~\/|[A-Za-z]:[\\/])/.test(full)) return full;
    return step.summary ? extractTargetFromLine(step.summary) : null;
  }, [onOpenFile, step.category, step.input, step.summary]);
  const toolImages = useMemo(
    () => extractToolStepImages(step),
    [step],
  );

  return (
    <div
      data-chat-pos={pos} data-event-id={step.id} data-result-event-id={step.result?.id}
      data-projected-kind={projectedQuestion ? "interactive_question" : projectedStatus ? "status_update" : undefined}
      data-question-answered={questionItems.length > 0 ? String(isQuestionAnswered) : undefined}
      className={standalone ? "t3-work-block" : "t3-work-step"}
    >
      <div className="t3-work-row-wrap">
        <button
          type="button"
          className="t3-work-row"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          <span className={`t3-work-ic ${step.category}`}>
            {stepRunning ? <span className="act-spin" aria-label="运行中" /> : <CategoryIcon cat={step.category} />}
          </span>
          <span className="t3-step-name" title={step.name}>{friendlyStepLabel(step.name, step)}</span>
          {previewText ? <span className="t3-work-preview mono truncate" title={previewText}>{previewText}</span> : <span className="t3-work-preview" />}
          {step.isError ? (
            <span className="act-step-state error" title="执行失败">
              <AlertCircle size={13} />
            </span>
          ) : null}
          <ChevronRight size={12} className={`act-chev t3-work-chev${open ? " open" : ""}`} />
        </button>
        {fileTarget && onOpenFile ? (
          <button
            type="button"
            className="t3-open-file-link"
            title={`在标签页打开 ${fileTarget}`}
            onClick={() => onOpenFile(fileTarget)}
          >
            打开文件
          </button>
        ) : null}
      </div>
      {sub && onOpenSub ? (
        <SubtaskList sessions={[sub]} onOpenSub={onOpenSub} onOpenSubAside={onOpenSubAside} />
      ) : null}
      {standalone && todoItems.length > 0 ? (
        <div style={{ padding: "2px 0 6px 24px" }}>
          <TodoChecklistCard items={todoItems} />
        </div>
      ) : null}
      {questionItems.length > 0 ? (
        isQuestionAnswered ? (
          <div className="chat-q-card is-answered t3-indented-block">
            {questionAnswers.length > 0 ? (
              questionAnswers.map((ans, ai) => {
                const matchedQ = questionItems[ai];
                const unselectedOpts =
                  matchedQ?.options.filter((_, oi) => !ans.matchedOptionIndices.includes(oi)) ?? [];
                return (
                  <div key={ai} className="chat-q-item is-answered">
                    {questionAnswers.length > 1 || ans.header || matchedQ?.question ? (
                      <div className="chat-q-title is-compact">
                        {ans.header ? <span className="chat-q-tag">{ans.header}</span> : null}
                        <span>{ans.question || matchedQ?.question}</span>
                      </div>
                    ) : null}
                    <div className="chat-q-answer-row">
                      <span className={`chat-q-answer-badge${ans.cancelled ? " is-cancelled" : ""}`}>
                        {ans.cancelled ? <X size={11} aria-hidden="true" /> : <Check size={11} aria-hidden="true" />}
                        <span>{ans.cancelled ? "已取消" : ans.isCustom ? "已回复" : "已选"}</span>
                      </span>
                      {ans.answers.length > 0 ? (
                        <div className="chat-q-chosen-list">
                          {ans.answers.map((val, vi) => (
                            <span key={vi} className="chat-q-chosen">
                              {val}
                            </span>
                          ))}
                        </div>
                      ) : null}
                      {unselectedOpts.length > 0 ? (
                        <button
                          type="button"
                          className="chat-q-more-btn"
                          onClick={() => setShowOtherOptions((v) => !v)}
                        >
                          {showOtherOptions ? "收起其他选项" : `其余 ${unselectedOpts.length} 项`}
                        </button>
                      ) : null}
                    </div>
                    {showOtherOptions && unselectedOpts.length > 0 ? (
                      <div className="chat-q-opts is-muted">
                        {unselectedOpts.map((opt, oi) => (
                          <span key={oi} className="chat-q-opt">
                            <span>{opt.title}</span>
                          </span>
                        ))}
                      </div>
                    ) : null}
                  </div>
                );
              })
            ) : (
              <div className="chat-q-answer-row">
                <span className="chat-q-answer-badge">
                  <Check size={11} aria-hidden="true" />
                  <span>已确认</span>
                </span>
                <span className="chat-q-pending-note">点击上方标题可查看完整记录</span>
              </div>
            )}
          </div>
        ) : isActiveDeckQuestion ? (
          <div className="chat-q-card is-active-deck t3-indented-block">
            <span className="chat-q-pending-note">请在下方确认卡片中直接选择或回复</span>
          </div>
        ) : (
          <div className="chat-q-card t3-indented-block">
            {questionItems.map((q, qi) => (
              <div key={qi} className="chat-q-item">
                <div className="chat-q-title">
                  {q.header ? <span className="chat-q-tag">{q.header}</span> : null}
                  {q.multiSelect ? <span className="chat-q-tag">多选</span> : null}
                  <span className="chat-q-tag">待回复</span>
                  <span>{q.question}</span>
                </div>
                {q.options.length > 0 ? (
                  <div className="chat-q-opts">
                    {q.options.map((opt, oi) => (
                      <span key={oi} className={`chat-q-opt${opt.recommended ? " rec" : ""}`}>
                        {opt.recommended ? <span className="chat-q-rec">推荐</span> : null}
                        <span>{opt.title}</span>
                      </span>
                    ))}
                  </div>
                ) : null}
              </div>
            ))}
          </div>
        )
      ) : null}
      {diffLines.length > 0 ? (
        <div className="chat-edit-diff mono t3-indented-block">
          {diffLines.map((dl, idx) => (
            <div key={idx} className={`chat-edit-diff-line ${dl.kind}`}>
              <span>{dl.kind === "del" ? "-" : "+"}</span>
              <span>{dl.text}</span>
            </div>
          ))}
        </div>
      ) : null}
      {toolImages.length > 0 ? (
        <div style={{ padding: "2px 0 6px 26px" }}>
          <InlineImageStrip
            targets={toolImages}
            agentKey={agentKey}
            deviceId={deviceId}
            cwd={cwd}
            onOpenFile={onOpenFile}
          />
        </div>
      ) : null}
      {open ? (
        <div className="act-step-io t3-indented-block">
          {formattedInput ? <IoBlock title="输入参数" content={formattedInput} /> : null}
          {step.result ? (
            <IoBlock title={step.isError ? "输出（出错）" : "输出"} content={formattedOutput || "（无输出）"} error={step.isError} />
          ) : (
            <div className="faint">{stepRunning ? "正在执行，结果到达后将自动更新…" : "该步骤已中断或未返回输出"}</div>
          )}
        </div>
      ) : null}
    </div>
  );
});

/** Group related activities under a compact, borderless work log header. */
const ActivityGroupItem = memo(function ActivityGroupItem({
  turnStartedAt, row, isWorking = false, isLiveTail, turnActive = true, isVisible = true,
  scopeKey, freshLiveIds, activeQuestionCallId, subsByCall, agentKey, deviceId, cwd,
  onOpenSub, onOpenSubAside, onOpenFile,
}: {
  turnStartedAt?: number | null;
  row: Extract<ChatRow, { kind: "activity_group" }>;
  isWorking?: boolean; isLiveTail?: boolean; turnActive?: boolean; isVisible?: boolean;
  scopeKey?: string; freshLiveIds?: ReadonlySet<string>; activeQuestionCallId?: string | null;
  subsByCall: Map<string, SubSession>; agentKey?: string; deviceId?: string; cwd?: string;
  onOpenSub?: (sub: SubSession) => void; onOpenSubAside?: (sub: SubSession) => void; onOpenFile?: (target: string) => void;
}) {
  const traceStyle = useCompactTraceStyle();
  const liveTail = isLiveTail ?? isWorking;
  const hasFollowingAssistant = Boolean(row.hasFollowingAssistant);
  const turnWorking = isActivityGroupTurnWorking({ turnActive, isLiveTail: liveTail, hasFollowingAssistant });
  const groupStreamingThinking = Boolean(
    turnActive && (row.streamingThinking || (isWorking && !row.activeStep && row.entries.length > 0 && row.entries[row.entries.length - 1]?.kind === "thinking")),
  );
  const groupActive = resolveActivityGroupActive({
    turnActive, isLiveTail: liveTail, rowRunning: Boolean(row.running), groupStreamingThinking, hasFollowingAssistant,
  });
  const effectiveScope = scopeKey || agentKey;
  const promotedThinkingLookup = useMemo(() => {
    const ids = row.id.startsWith("group:") ? [row.id.slice(6)] : [];
    for (const en of row.entries) if (en.kind === "thinking" && !ids.includes(en.id)) ids.push(en.id);
    return ids.length > 0 ? { blockKind: "thinking" as const, blockIds: ids } : undefined;
  }, [row.entries, row.id]);
  const hasPromotedOpenThought = row.entries.some(
    (en) => en.kind === "thinking" && readTraceCollapseChoice(effectiveScope, "thinking", en.id) === true,
  );
  const groupOpenCtrl = usePersistentTraceOpen({
    scopeKey: effectiveScope,
    blockKind: "activity_group",
    blockId: row.id,
    fallbackLookup: promotedThinkingLookup,
    surface: "agent_chat",
    mode: "detailed",
    active: traceStyle === "detailed",
    defaultInitialOpen: resolveActivityGroupInitialOpen({
      groupActive, turnActive, isWorking: liveTail, defaultOpen: Boolean(row.defaultOpen), hasFollowingAssistant, hasPromotedOpenThought,
    }),
    resolveAutoNext: (prev, userToggled) => resolveNextActivityGroupOpen({
      prevOpen: prev, userToggled, groupActive, turnActive, isWorking: liveTail, defaultOpen: Boolean(row.defaultOpen), hasFollowingAssistant,
    }),
  });
  const open = groupOpenCtrl.open;
  const userToggledRef = useRef(groupOpenCtrl.userToggled);
  userToggledRef.current = groupOpenCtrl.userToggled;
  const [showAll, setShowAll] = useState(false);

  const visibleEntries = useMemo(() => {
    if (!open) return [];
    const list = row.entries ?? [];
    return showAll || list.length <= STEP_WINDOW ? list : list.slice(-STEP_WINDOW);
  }, [open, row.entries, showAll]);

  const hiddenCount = open && !showAll && (row.entries?.length ?? 0) > STEP_WINDOW ? (row.entries?.length ?? 0) - STEP_WINDOW : 0;
  const subSessions = useMemo(
    () => row.tools.map((t) => subsByCall.get(t.callId)).filter((s): s is SubSession => Boolean(s)),
    [row.tools, subsByCall],
  );
  const latestTodos = useMemo(() => {
    for (let i = row.tools.length - 1; i >= 0; i -= 1) {
      const t = row.tools[i]!;
      if (/^todo_?write$/i.test(t.name.trim())) {
        const parsed = extractTodoEntries(t.input);
        if (parsed.length > 0) return parsed;
      }
    }
    return [];
  }, [row.tools]);
  const lastEntryId = row.entries.length > 0 ? row.entries[row.entries.length - 1]!.id : null;
  const livePreview = row.activeStep
    ? row.activeStep.summary
      ? `${friendlyStepLabel(row.activeStep.name, row.activeStep)} · ${row.activeStep.summary}`
      : friendlyStepLabel(row.activeStep.name, row.activeStep)
    : row.latestThought
      ? sanitizeThinkingPreviewText(extractThinkingPreview(row.latestThought, groupStreamingThinking)) ||
        sanitizeThinkingPreviewText(row.latestThought) ||
        undefined
      : row.thoughts.length
        ? sanitizeThinkingPreviewText(
            extractThinkingPreview(row.thoughts[row.thoughts.length - 1]!, groupStreamingThinking),
          ) ||
          sanitizeThinkingPreviewText(row.thoughts[row.thoughts.length - 1]!) ||
          undefined
        : undefined;
  const sanitizedDetailLine = row.detailLine ? sanitizeThinkingPreviewText(row.detailLine) : "";
  const compactSeries = row.series
    .map((s) => {
      const lbl = friendlyStepLabel(s.name);
      return s.count > 1 ? `${lbl} ×${s.count}` : lbl;
    })
    .join(" · ");
  const headerTitle =
    groupStreamingThinking && !row.activeStep
      ? row.tools.length > 0
        ? `思考中… · 已调用 ${row.tools.length} 个工具`
        : "思考中…"
      : row.headline;

  if (traceStyle === "deepseek" || traceStyle === "t3") {
    const extras =
      latestTodos.length > 0 || (subSessions.length > 0 && onOpenSub) ? (
        <>
          {latestTodos.length > 0 ? (
            <div style={{ padding: "2px 0 2px 4px" }}>
              <TodoChecklistCard items={latestTodos} />
            </div>
          ) : null}
          {subSessions.length > 0 && onOpenSub
            ? <SubtaskList key={effectiveScope} sessions={subSessions} onOpenSub={onOpenSub} onOpenSubAside={onOpenSubAside} />
            : null}
        </>
      ) : null;

    return (
      <CompactTraceViewport
        turnStartedAt={turnStartedAt}
        mode={traceStyle}
        row={row}
        groupActive={groupActive}
        turnWorking={turnWorking}
        isVisible={isVisible}
        traceScopeKey={effectiveScope}
        traceSurface="agent_chat"
        onOpenFile={onOpenFile}
        renderThinkingBody={(text, isStreaming) => (
          <RichMarkdown
            text={normalizeReasoningText(text)} settleTail
            streaming={isStreaming}
            onOpenFile={onOpenFile}
          />
        )}
        renderExtras={extras}
      />
    );
  }

  return (
    <div data-chat-pos={row.pos} data-event-id={row.id} className={`t3-work-block${groupActive ? " running" : row.failedCount > 0 ? " error" : ""}`}>
      <div className="t3-work-row-wrap">
        <button
          type="button"
          className="t3-work-row"
          aria-expanded={open}
          onKeyDown={groupOpenCtrl.onKeyDown}
          onClick={(e) => { userToggledRef.current = true; groupOpenCtrl.toggle(e); }}
        >
          <span className={`t3-work-ic${groupActive ? " running" : row.failedCount > 0 ? " error" : ""}`}>
            {groupActive ? <span className="act-spin" aria-label="运行中" /> : row.failedCount > 0 ? <AlertCircle size={13} /> : <Wrench size={13} />}
          </span>
          <span className={`t3-work-title${groupActive ? " t3-live-shine" : ""}${groupStreamingThinking && !row.activeStep ? " is-streaming" : ""}`}>
            {headerTitle}
          </span>
          {compactSeries ? (
            <span className="t3-work-summary truncate" title={sanitizedDetailLine || compactSeries}>
              {compactSeries}
            </span>
          ) : sanitizedDetailLine ? (
            <span className="t3-work-summary truncate" title={sanitizedDetailLine}>
              {sanitizedDetailLine}
            </span>
          ) : (
            <span className="t3-work-summary" />
          )}
          {!open && groupActive && row.failedCount > 0 ? <span className="ctv-ds-err-pill" data-testid="activity-group-collapsed-error">{row.failedCount} 处异常</span> : null}
          {row.endTs > 0 ? (
            <span className="t3-work-time">{clockStr(row.endTs)}</span>
          ) : null}
          <ChevronRight size={13} className={`act-chev t3-work-chev${open ? " open" : ""}`} />
        </button>
      </div>

      {!open && groupActive && livePreview ? (
        <div className="t3-work-live" title={livePreview}>
          {groupStreamingThinking && !row.activeStep ? (
            <StreamingThinkingPreview
              text={row.latestThought ?? row.thoughts[row.thoughts.length - 1] ?? livePreview}
              streaming
              animateFromStart={Boolean(isVisible && lastEntryId && freshLiveIds?.has(lastEntryId))}
              instant={!isVisible}
              streamKey={lastEntryId ? `${scopeKey ?? ""}:${lastEntryId}:group-preview` : undefined}
            />
          ) : (
            <span className="t3-live-shine truncate">{livePreview}</span>
          )}
        </div>
      ) : null}

      {!open && latestTodos.length > 0 ? (
        <div style={{ padding: "4px 0 4px 24px" }}>
          <TodoChecklistCard items={latestTodos} />
        </div>
      ) : null}

      {!open && subSessions.length > 0 && onOpenSub
        ? <SubtaskList key={effectiveScope} sessions={subSessions} onOpenSub={onOpenSub} onOpenSubAside={onOpenSubAside} />
        : null}

      {open ? (
        <div className="t3-work-children">
          {latestTodos.length > 0 ? (
            <div style={{ padding: "4px 0" }}>
              <TodoChecklistCard items={latestTodos} />
            </div>
          ) : null}
          {hiddenCount > 0 ? (
            <button type="button" className="t3-more-steps" onClick={() => setShowAll(true)}>
              还有更早的 {hiddenCount} 个步骤 · 展开全部 {row.entries.length} 步
            </button>
          ) : null}
          {visibleEntries.length > 0 ? (
            visibleEntries.map((entry) => {
              if (entry.kind === "thinking") {
                const entryStreaming = Boolean(groupActive && (entry.streaming || (groupStreamingThinking && entry.id === lastEntryId)));
                return (
                  <InlineThinkingEntry
                    turnStartedAt={turnStartedAt}
                    key={entry.id}
                    entryId={entry.id}
                    scopeKey={effectiveScope}
                    agentKey={agentKey}
                    text={entry.text}
                    streaming={entryStreaming}
                    animateFromStart={Boolean(isVisible && entry.id === lastEntryId && freshLiveIds?.has(entry.id))}
                    isVisible={isVisible}
                    streamKey={scopeKey ? `${scopeKey}:${entry.id}` : entry.id}
                    onOpenFile={onOpenFile}
                  />
                );
              }
              if (entry.kind === "note") {
                return (
                  <details key={entry.id} className="t3-inline-thought">
                    <summary><Info size={12} /><span>{entry.summary}</span></summary>
                    <div className="t3-thought-detail">{entry.text}</div>
                  </details>
                );
              }
              return (
                <ToolStepItem
                  key={entry.step.id}
                  step={entry.step}
                  sub={subsByCall.get(entry.step.callId)}
                  agentKey={agentKey}
                  deviceId={deviceId}
                  cwd={cwd}
                  activeQuestionCallId={activeQuestionCallId}
                  turnActive={turnActive}
                  onOpenSub={onOpenSub}
                  onOpenSubAside={onOpenSubAside}
                  onOpenFile={onOpenFile}
                />
              );
            })
          ) : (
            <>
              {row.thoughts.map((t, i) => (
                <InlineThinkingEntry
                  turnStartedAt={turnStartedAt}
                  key={i}
                  text={t}
                  streaming={groupActive && groupStreamingThinking && i === row.thoughts.length - 1}
                  labelSuffix={row.thoughts.length > 1 ? ` #${i + 1}` : undefined}
                  onOpenFile={onOpenFile}
                />
              ))}
              {row.tools.map((step) => (
                <ToolStepItem
                  key={step.id}
                  step={step}
                  sub={subsByCall.get(step.callId)}
                  agentKey={agentKey}
                  deviceId={deviceId}
                  cwd={cwd}
                  activeQuestionCallId={activeQuestionCallId}
                  turnActive={turnActive}
                  onOpenSub={onOpenSub}
                  onOpenSubAside={onOpenSubAside}
                  onOpenFile={onOpenFile}
                />
              ))}
              {row.notes.map((n, i) => (
                <details key={i} className="t3-inline-thought">
                  <summary>
                    <Info size={12} />
                    <span>{n.summary}</span>
                  </summary>
                  <div className="t3-thought-detail">{n.text}</div>
                </details>
              ))}
            </>
          )}
        </div>
      ) : null}
    </div>
  );
});

export const UserRowItem = memo(function UserRowItem({
  row,
  agentKey,
  deviceId,
  cwd,
  isWorking = false,
  onOpenFile,
  onRewindToMessage,
}: {
  row: Extract<ChatRow, { kind: "user" }>;
  agentKey?: string;
  deviceId?: string;
  cwd?: string;
  isWorking?: boolean;
  onOpenFile?: (target: string) => void;
  onRewindToMessage?: (eventId: string) => void;
  onSendPrompt?: (promptText: string) => void;
}) {
  const [showInjected, setShowInjected] = useState(false);
  const toast = useToast();
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const copyTimerRef = useRef<number | null>(null);
  useEffect(() => () => {
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
  }, []);
  const handleCopyUserText = useCallback(async () => {
    const payload = typeof row.copyText === "string" && row.copyText.length > 0
      ? row.copyText
      : (row.text || row.attachedLines.join("\n"));
    if (!payload.trim()) return;
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    let ok = false;
    try {
      ok = Boolean(await copyToClipboard(payload));
    } catch {
      ok = false;
    }
    setCopied(ok);
    if (typeof setCopyFailed === "function") setCopyFailed(!ok);
    const USER_COPY_FEEDBACK_MS = ok ? 1600 : 2400;
    copyTimerRef.current = window.setTimeout(() => {
      setCopied(false);
      if (typeof setCopyFailed === "function") setCopyFailed(false);
      copyTimerRef.current = null;
    }, USER_COPY_FEEDBACK_MS);
  }, [row.attachedLines, row.copyText, row.text]);
  const isLong = useMemo(() => {
    if (!row.text) return false;
    return row.text.length > 900 || row.text.split("\n").length > 12;
  }, [row.text]);
  const parsedInline = useMemo(
    () => parseMessageImageSegments(row.text, { respectCodeFences: true, splitInlinePaths: true }),
    [row.text],
  );
  const inlineVideoTargets = useMemo(() => {
    if (!row.text) return [];
    return parseMessageVideoSegments(row.text, { respectCodeFences: true, splitInlinePaths: true }).targets;
  }, [row.text]);
  const trailingImageTargets = useMemo(() => {
    if (!row.attachedLines.length) return [];
    const inlineSet = new Set(parsedInline.targets.map((t) => t.trim()));
    return extractImageTargets(row.attachedLines).filter((t) => !inlineSet.has(t.trim()));
  }, [parsedInline.targets, row.attachedLines]);
  const trailingVideoTargets = useMemo(() => {
    if (!row.attachedLines.length) return [];
    const inlineSet = new Set(inlineVideoTargets.map((t) => t.trim()));
    return extractVideoTargets(row.attachedLines).filter((t) => !inlineSet.has(t.trim()));
  }, [inlineVideoTargets, row.attachedLines]);
  const allImageTargets = useMemo(
    () => [...parsedInline.targets, ...trailingImageTargets],
    [parsedInline.targets, trailingImageTargets],
  );
  const allVideoTargets = useMemo(
    () => [...inlineVideoTargets, ...trailingVideoTargets],
    [inlineVideoTargets, trailingVideoTargets],
  );
  const attachTargets = useMemo(() => {
    if (!row.attachedLines.length) return [];
    const mediaSet = new Set([...allImageTargets, ...allVideoTargets].map((t) => t.trim()));
    return row.attachedLines
      .map((line) => {
        const target = extractTargetFromLine(line);
        const label = (target || line).split(/[\\/]/).filter(Boolean).pop() || line;
        return { raw: line, target, label };
      })
      .filter((att) => {
        if (att.target && mediaSet.has(att.target.trim())) return false;
        if (allImageTargets.length > 0 && /^\[(?:Image|图片)\s*#?\d*\]$/i.test(att.raw.trim())) return false;
        if (allVideoTargets.length > 0 && /^\[(?:Video|视频)\s*#?\d*\]$/i.test(att.raw.trim())) return false;
        return true;
      });
  }, [allImageTargets, allVideoTargets, row.attachedLines]);

  const renderTextWithInlineVideos = (textChunk: string, keyPrefix: string) => {
    const vidParsed = parseMessageVideoSegments(textChunk, { respectCodeFences: true, splitInlinePaths: true });
    if (!vidParsed.hasInlineVideos) {
      return (
        <div key={keyPrefix} className="user-msg-text">
          {textChunk}
        </div>
      );
    }
    return vidParsed.segments.map((vseg, vIdx) =>
      vseg.kind === "text" ? (
        <div key={`${keyPrefix}-t-${vIdx}`} className="user-msg-text">
          {vseg.text}
        </div>
      ) : (
        <InlineVideoStrip
          key={`${keyPrefix}-v-${vIdx}`}
          inline
          targets={vseg.targets}
          agentKey={agentKey}
          deviceId={deviceId}
          cwd={cwd}
          onOpenFile={onOpenFile}
        />
      ),
    );
  };

  return (
    <>
      {row.text ? (
        <div className={`bubble user${isLong && !expanded ? " is-folded" : ""}`}>
          <div className="user-msg-body">
            {parsedInline.hasInlineImages ? (
              parsedInline.segments.map((seg, idx) =>
                seg.kind === "text" ? (
                  renderTextWithInlineVideos(seg.text, `t-${idx}`)
                ) : (
                  <InlineImageStrip
                    key={`img-${idx}`}
                    inline
                    fallbackPath={seg.replacedLine}
                    targets={seg.targets}
                    agentKey={agentKey}
                    deviceId={deviceId}
                    cwd={cwd}
                    onOpenFile={onOpenFile}
                  />
                ),
              )
            ) : inlineVideoTargets.length > 0 ? (
              renderTextWithInlineVideos(row.text, "u")
            ) : (
              row.text
            )}
          </div>
          {isLong ? (
            <button
              type="button"
              className="user-fold-btn"
              onClick={() => setExpanded((v) => !v)}
            >
              {expanded ? "收起" : "展开全部"}
            </button>
          ) : null}
        </div>
      ) : null}
      <InlineImageStrip
        targets={trailingImageTargets}
        agentKey={agentKey}
        deviceId={deviceId}
        cwd={cwd}
        onOpenFile={onOpenFile}
      />
      <InlineVideoStrip
        targets={trailingVideoTargets}
        agentKey={agentKey}
        deviceId={deviceId}
        cwd={cwd}
        onOpenFile={onOpenFile}
      />
      {attachTargets.length > 0 ? (
        onOpenFile ? (
          <div className="chat-att-list" title={row.attachedLines.join("\n")}>
            {attachTargets.map((att, idx) => (
              <MobileAttachmentChipWeb key={`${att.raw}-${idx}`} label={att.label} target={att.target} onOpenFile={onOpenFile} />
            ))}
          </div>
        ) : (
          <div className="chat-attach-note row" style={{ gap: 5 }} title={row.attachedLines.join("\n")}>
            <Paperclip size={12} />
            <span>已附带 {attachTargets.length} 个文件</span>
          </div>
        )
      ) : row.attachedCount > 0 && allImageTargets.length === 0 && allVideoTargets.length === 0 ? (
        <div className="chat-attach-note row" style={{ gap: 5 }} title={row.attachedLines.join("\n")}>
          <Paperclip size={12} />
          <span>已附带 {row.attachedCount} 个文件/图片</span>
        </div>
      ) : null}
      {row.injected ? (
        <button type="button" className="chat-attach-note" onClick={() => setShowInjected((v) => !v)} style={{ cursor: "pointer" }}>
          {showInjected ? row.injected : "附加系统上下文（点击查看）"}
        </button>
      ) : null}
      {row.ts > 0 || Boolean(row.text?.trim()) || onRewindToMessage ? (
        <div className="bubble-time-meta t3-hover-meta" title={fullTimeTitle(row.ts, row.pos)}>
          {row.ts > 0 ? <span>{clockStr(row.ts)}</span> : null}
          <span className="user-msg-actions">
            {row.text?.trim() || row.copyText?.trim() ? (
              <button
                type="button"
                className={`user-msg-action-btn t3-meta-copy-btn${copied ? " is-copied" : copyFailed ? " is-copy-failed" : ""}`}
                aria-label="复制消息"
                title={copied ? "已复制用户输入" : copyFailed ? "复制失败，点击重试" : "复制用户输入"}
                onMouseDown={(ev) => ev.preventDefault()}
                onClick={handleCopyUserText}
              >
                {copied ? <Check size={11} /> : <Copy size={11} />}
                <span>{copied ? "已复制" : copyFailed ? "复制失败" : "复制"}</span>
              </button>
            ) : null}
            {row.text?.trim() && onRewindToMessage ? (
              <span className="user-msg-action-sep" aria-hidden="true" />
            ) : null}
            {onRewindToMessage ? (
              <button
                type="button"
                className="user-msg-action-btn is-rewind"
                aria-label="回退到此处"
                title={isWorking ? "运行中暂不可回退" : "回退到此消息并带回输入框"}
                disabled={isWorking}
                onClick={() => onRewindToMessage(row.id)}
              >
                <RotateCcw size={11} />
                <span>回退</span>
              </button>
            ) : null}
          </span>
        </div>
      ) : null}
    </>
  );
});

/** Isolated uncapped-Hz leaf for streaming assistant Markdown (stable prefix stays memoized; only tail re-parses). */
const StreamingAssistantBody = memo(function StreamingAssistantBody({
  targetText,
  streaming,
  explicitPartial,
  animateFromStart = false,
  instant = false,
  streamKey,
  agentKey,
  deviceId,
  cwd,
  onOpenFile,
}: {
  targetText: string;
  streaming: boolean;
  explicitPartial: boolean;
  animateFromStart?: boolean;
  instant?: boolean;
  streamKey?: string;
  agentKey?: string;
  deviceId?: string;
  cwd?: string;
  onOpenFile?: (target: string) => void;
}) {
  const { displayedText, isAnimating } = useSmoothStreamText(targetText, streaming, {
    instant,
    animateFromStart,
    allowDrainAfterStop: animateFromStart,
    targetLagMs: animateFromStart ? 200 : undefined,
    streamKey,
  });
  const showCaret = explicitPartial || (streaming && isAnimating);

  const mayHaveImages = useMemo(() => createMediaProbe(hasPotentialImageExt), []);
  const parsedInline = useMemo(
    () => mayHaveImages(displayedText) ?
      parseMessageImageSegments(displayedText, {
        respectCodeFences: true,
        ignoreInlineCode: true,
        relativeMarkdownOnly: true,
        maskUnclosedInlineCode: showCaret || streaming,
      }) : null,
    [displayedText, mayHaveImages, showCaret, streaming],
  );

  return (
    <div
      className={`t3-assistant-body${showCaret ? " is-streaming" : ""}`}
      data-streaming={showCaret ? "true" : undefined}
    >
      <div className="chat-stream-md">
        <div className={`chat-stream-tail${showCaret ? " is-streaming" : ""}`}>
          {parsedInline?.hasInlineImages ? (
            parsedInline.segments.map((seg, idx) =>
              seg.kind === "text" ? (
                <RichMarkdown
                  key={`t-${idx}`}
                  text={seg.text} settleTail
                  streaming={showCaret && idx === parsedInline.segments.length - 1}
                  onOpenFile={onOpenFile}
                />
              ) : (
                <InlineImageStrip key={`img-${idx}`} inline fallbackPath={seg.replacedLine} targets={seg.targets} agentKey={agentKey} deviceId={deviceId} cwd={cwd} onOpenFile={onOpenFile} />
              ),
            )
          ) : (
            <RichMarkdown text={displayedText} streaming={showCaret} settleTail onOpenFile={onOpenFile} />
          )}
        </div>
      </div>
      {showCaret ? <span className="chat-stream-caret chat-stream-caret-block" aria-hidden="true" /> : null}
    </div>
  );
});

const AssistantRowItem = memo(function AssistantRowItem({
  row,
  projectedMeta,
  isLiveTail = false,
  turnActive = true,
  animateFromStart = false,
  isVisible = true,
  streamKey,
  agentKey,
  deviceId,
  cwd,
  onOpenFile,
  turnDiff,
}: {
  row: Extract<ChatRow, { kind: "assistant" }>;
  projectedMeta?: ProjectedAssistantMeta;
  isLiveTail?: boolean;
  turnActive?: boolean;
  animateFromStart?: boolean;
  isVisible?: boolean;
  streamKey?: string;
  agentKey?: string;
  deviceId?: string;
  cwd?: string;
  onOpenFile?: (target: string) => void;
  turnDiff?: TurnDiffSummary;
}) {
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const explicitlyFinalized = row.partial === false;
  const explicitPartial = Boolean(turnActive && (row.streaming || row.partial === true));
  const activeStreaming = Boolean(turnActive && !explicitlyFinalized && (explicitPartial || isLiveTail));
  const wasLiveRef = useRef(false);
  if (animateFromStart || activeStreaming) wasLiveRef.current = true;
  const useLiveStream = wasLiveRef.current;
  const parsedInline = useMemo(
    () =>
      useLiveStream
        ? null
        : parseMessageImageSegments(row.text, {
            respectCodeFences: true,
            ignoreInlineCode: true,
            relativeMarkdownOnly: true,
          }),
    [row.text, useLiveStream],
  );
  const mayHaveVideo = useMemo(() => useLiveStream ? createMediaProbe(hasPotentialVideoExt) : null, [useLiveStream]);
  const assistantVideoTargets = useMemo(() => !mayHaveVideo || mayHaveVideo(row.text)
    ? extractVideoTargets(row.text) : [], [row.text, mayHaveVideo]);
  const shortModel = row.model ? shortModelLabel(row.model) : undefined;
  const baseMetaTitle = fullTimeTitle(row.ts, row.pos);
  const metaTitle = projectedMeta
    ? [baseMetaTitle, projectedMeta.provenanceTitle].filter(Boolean).join(" · ")
    : baseMetaTitle;
  return (
    <div
      data-chat-pos={row.pos} data-event-id={row.id}
      data-projected-kind={projectedMeta ? "user_visible_message" : undefined}
      data-projected-channel={projectedMeta?.channel}
      data-delivery-state={projectedMeta?.deliveryState}
      data-call-id={projectedMeta?.callId}
      data-projected-retry={projectedMeta?.isRetry ? "true" : undefined}
      className={`bubble-row assistant t3-assistant-row${explicitPartial ? " is-streaming" : ""}`}
    >
      {useLiveStream ? (
        <StreamingAssistantBody
          targetText={row.text}
          streaming={activeStreaming}
          explicitPartial={explicitPartial}
          animateFromStart={Boolean(animateFromStart)}
          instant={!isVisible}
          streamKey={streamKey}
          agentKey={agentKey}
          deviceId={deviceId}
          cwd={cwd}
          onOpenFile={onOpenFile}
        />
      ) : (
        <div className="t3-assistant-body">
          {parsedInline?.hasInlineImages ? (
            parsedInline.segments.map((seg, idx) =>
              seg.kind === "text" ? (
                <RichMarkdown key={`t-${idx}`} text={seg.text} onOpenFile={onOpenFile} />
              ) : (
                <InlineImageStrip key={`img-${idx}`} inline fallbackPath={seg.replacedLine} targets={seg.targets} agentKey={agentKey} deviceId={deviceId} cwd={cwd} onOpenFile={onOpenFile} />
              ),
            )
          ) : (
            <RichMarkdown text={row.text} onOpenFile={onOpenFile} />
          )}
        </div>
      )}
      <InlineVideoStrip
        targets={assistantVideoTargets}
        agentKey={agentKey}
        deviceId={deviceId}
        cwd={cwd}
        onOpenFile={onOpenFile}
      />
      {row.ts > 0 || shortModel || row.text || turnDiff?.hasChanges ? (
        <div
          className="bubble-time-meta t3-hover-meta assistant"
          title={metaTitle}
          aria-label={projectedMeta?.provenanceTitle}
        >
          {turnDiff?.hasChanges ? <TurnDiffBadgeWithDrawer summary={turnDiff} onOpenFile={onOpenFile} /> : null}
          {row.ts > 0 ? <span>{clockStr(row.ts)}</span> : null}
          {shortModel ? <span className="mono truncate">{shortModel}</span> : null}
          {row.text ? (
            <button
              type="button"
              className={`t3-meta-copy${copyFailed ? " is-copy-failed" : ""}`}
              aria-label="复制回复内容"
              title={copied ? "已复制回复" : copyFailed ? "复制失败，点击重试" : "复制回复"}
              onMouseDown={(ev) => ev.preventDefault()}
              onClick={() =>
                copyToClipboard(row.text)
                  .then((ok) => Boolean(ok))
                  .catch(() => false)
                  .then((ok) => {
                    setCopied(ok);
                    if (typeof setCopyFailed === "function") setCopyFailed(!ok);
                    window.setTimeout(() => {
                      setCopied(false);
                      if (typeof setCopyFailed === "function") setCopyFailed(false);
                    }, ok ? 1500 : 2400);
                  })
              }
            >
              {copied ? <Check size={11} /> : <Copy size={11} />}
              {copyFailed ? <span>复制失败</span> : null}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
});

/** Formats a local `HH:mm` clock label for message and turn timestamps. */
export const clockStr = (ts: number): string => {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};

/** Formats full timestamp + monotonic event `pos` for hover tooltips. */
export function fullTimeTitle(ts: number, pos?: string): string | undefined {
  const parts: string[] = [];
  if (ts > 0 && Number.isFinite(ts)) {
    const d = new Date(ts);
    const pad = (n: number) => String(n).padStart(2, "0");
    parts.push(`${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`);
  }
  if (pos) parts.push(`序号 #${pos}`);
  return parts.length ? parts.join(" · ") : undefined;
}

function shortModelLabel(raw: string): string {
  const trimmed = raw.trim();
  return trimmed.split("/").pop() || trimmed;
}

export const CommandResultCard = memo(function CommandResultCard({
  command,
  text,
  isError,
  panelState,
  ts,
  pos,
  onSwitchToTerminal,
  onDismissPanel,
  onDismissCard,
}: {
  command: string;
  text: string;
  isError?: boolean;
  panelState?: "none" | "closed" | "interactive_open";
  ts: number;
  pos?: string;
  onSwitchToTerminal?: () => void;
  onDismissPanel?: () => void;
  onDismissCard?: () => void;
}) {
  const toast = useToast();
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const lineCount = useMemo(() => (text ? text.split("\n").length : 0), [text]);
  const collapsible = lineCount > 14;
  const interactive = panelState === "interactive_open";

  return (
    <div
      className={`chat-cmd-card${isError ? " is-error" : ""}${interactive ? " is-interactive" : ""}`}
      data-chat-pos={pos}
      title={fullTimeTitle(ts, pos)}
    >
      <div className="chat-cmd-head">
        <span className="chat-cmd-badge mono">
          {isError ? <AlertCircle size={12} /> : <Terminal size={12} />}
          <span>{command}</span>
        </span>
        {ts > 0 ? <span className="chat-cmd-time">{clockStr(ts)}</span> : null}
        <span className="grow" />
        {text ? (
          <button
            type="button"
            className={`chat-cmd-btn${copyFailed ? " is-copy-failed" : ""}`}
            aria-label="复制输出"
            title={copied ? "已复制输出" : copyFailed ? "复制失败，点击重试" : "复制输出"}
            onMouseDown={(ev) => ev.preventDefault()}
            onClick={() => {
              void copyToClipboard(text)
                .then((ok) => Boolean(ok))
                .catch(() => false)
                .then((ok) => {
                  setCopied(ok);
                  setCopyFailed(!ok);
                  window.setTimeout(() => {
                    setCopied(false);
                    setCopyFailed(false);
                  }, ok ? 1500 : 2400);
                });
            }}
          >
            {copied ? <Check size={12} /> : <Copy size={12} />}
            {copyFailed ? <span>复制失败</span> : null}
          </button>
        ) : null}
        {onDismissCard ? (
          <button type="button" className="chat-cmd-btn" aria-label="收起结果" title="收起" onClick={onDismissCard}>
            <X size={12} />
          </button>
        ) : null}
      </div>
      {text ? (
        <pre className={`chat-cmd-body mono${collapsible && !expanded ? " is-collapsed" : ""}`}>{text}</pre>
      ) : interactive ? (
        <div className="chat-cmd-body">已在终端打开交互面板，请切到终端继续操作</div>
      ) : null}
      {collapsible || interactive ? (
        <div className="chat-cmd-foot">
          {collapsible ? (
            <button type="button" className="chat-cmd-link" onClick={() => setExpanded((v) => !v)}>
              {expanded ? "收起输出" : `展开完整输出（${lineCount} 行）`}
            </button>
          ) : null}
          <span className="grow" />
          {interactive && onSwitchToTerminal ? (
            <button type="button" className="chat-cmd-action primary" onClick={onSwitchToTerminal}>
              切到终端继续操作
            </button>
          ) : null}
          {interactive && onDismissPanel ? (
            <button type="button" className="chat-cmd-action" onClick={onDismissPanel}>
              关闭面板 (Esc)
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
});

/** Extracts ordered row/entry descriptors so live arrival tracking covers standalone and folded thinking blocks. */
export function collectDesktopLiveArrivalItems(rows: readonly ChatRow[]): LiveArrivalItem[] {
  const out: LiveArrivalItem[] = [];
  for (const r of rows) {
    if (r.kind === "assistant" || r.kind === "thinking") {
      out.push({ id: r.id, streamable: true, ts: r.ts });
    } else if (r.kind === "activity_group") {
      out.push({ id: r.id, streamable: false, ts: r.endTs });
      for (const en of r.entries) {
        if (en.kind === "thinking") {
          out.push({ id: en.id, streamable: true, ts: en.ts });
        }
      }
    } else {
      out.push({ id: r.id, streamable: false, ts: "ts" in r ? r.ts : undefined });
    }
  }
  return out;
}

/**
 * Returns the index of the single newest content row (ignoring trailing `command_result` cards).
 * Only this tail row may animate from char 0 or display a live caret — earlier rows above tool
 * calls or later turns are strictly finalized and never stream simultaneously.
 */
export function findLastContentRowIndex(rows: readonly Pick<ChatRow, "kind">[]): number {
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    if (rows[i]!.kind !== "command_result") return i;
  }
  return -1;
}

interface ChatTimelineRowsProps {
  rows: ChatRow[];
  subs: SubSession[];
  isWorking?: boolean;
  agentErrored?: boolean;
  isVisible?: boolean;
  isTailSegment?: boolean;
  liveTurn?: TimelineTurn | null;
  activeQuestionCallId?: string | null;
  sessionScopeKey?: string;
  freshLiveIds?: ReadonlySet<string>;
  agentKey?: string;
  deviceId?: string;
  cwd?: string;
  onOpenSub?: (sub: SubSession) => void;
  onOpenSubAside?: (sub: SubSession) => void;
  onOpenFile?: (target: string) => void;
  onSwitchToTerminal?: () => void;
  onDismissCommandPanel?: () => void;
  onRewindToMessage?: (eventId: string) => void;
  onSendPrompt?: (promptText: string) => void;
}

function sameTimelineProps(prev: ChatTimelineRowsProps, next: ChatTimelineRowsProps): boolean {
  // The parent keeps the subscription, unread count and live-arrival tracker
  // current. Only a hidden, parent-tracked segment may defer an append. Never
  // ignore changed callbacks, scope, visibility, edits, or a history trim.
  const canDefer = prev.isVisible === false && next.isVisible === false &&
    prev.sessionScopeKey && prev.freshLiveIds && next.freshLiveIds;
  const keys = Object.keys(prev) as (keyof ChatTimelineRowsProps)[];
  if (keys.length !== Object.keys(next).length) return false;
  for (const key of keys) {
    if (!Object.hasOwn(next, key)) return false;
    if (canDefer && (key === "rows" || key === "freshLiveIds" || key === "liveTurn")) continue;
    if (!Object.is(prev[key], next[key])) return false;
  }
  if (prev.rows === next.rows) return true;
  const length = prev.rows.length;
  if (!canDefer || !length || next.rows.length < length) return false;
  if (next.rows.length === length) {
    const tail = prev.rows[length - 1]!;
    const update = next.rows[length - 1]!;
    if ((tail.kind !== "assistant" && tail.kind !== "thinking") || update.kind !== tail.kind ||
        update.text.length <= tail.text.length || !update.text.startsWith(tail.text)) return false;
  }
  return prev.rows.every((row, i) => row.id === next.rows[i]!.id && row.kind === next.rows[i]!.kind);
}

export const ChatTimelineRows = memo(function ChatTimelineRows({
  rows,
  subs,
  isWorking = false,
  agentErrored = false,
  isVisible = true,
  isTailSegment = true, liveTurn,
  activeQuestionCallId = null,
  sessionScopeKey,
  freshLiveIds,
  agentKey,
  deviceId,
  cwd,
  onOpenSub,
  onOpenSubAside,
  onOpenFile,
  onSwitchToTerminal,
  onDismissCommandPanel,
  onRewindToMessage,
  onSendPrompt,
}: ChatTimelineRowsProps) {
  const subsByCall = useMemo(() => {
    const m = new Map<string, SubSession>();
    for (const s of subs) {
      if (s.parentCall && (m.get(s.parentCall)?.updatedAt ?? -Infinity) <= s.updatedAt) m.set(s.parentCall, s);
    }
    return m;
  }, [subs]);

  const fallbackTrackerRef = useRef<LiveArrivalTracker | null>(null);
  const effectiveFreshIds = useMemo(() => {
    if (freshLiveIds) return freshLiveIds;
    const scope = sessionScopeKey ?? agentKey ?? "";
    if (!fallbackTrackerRef.current) {
      fallbackTrackerRef.current = createLiveArrivalTracker(scope);
    }
    return updateLiveArrivalTracker(fallbackTrackerRef.current, {
      scopeKey: scope,
      items: collectDesktopLiveArrivalItems(rows),
      isWorking,
      isVisible,
    });
  }, [agentKey, freshLiveIds, isVisible, isWorking, rows, sessionScopeKey]);

  const effectiveWorking = Boolean(isWorking && !agentErrored);
  const projectedRows = useMemo(() => projectDesktopTimelineRows(rows), [rows]);
  const turnDiffByAnchorRow = useMemo(() => computeDesktopTurnDiffByAnchorRow(rows), [rows]);
  const lastContentIdx = useMemo(
    () => findLastContentRowIndex(projectedRows.map((entry) => entry.row)),
    [projectedRows],
  );
  const turn = liveTurn === undefined && effectiveWorking && isTailSegment ? resolveTimelineTurn(rows) : liveTurn;
  const scopePrefix = sessionScopeKey ?? agentKey ?? "";

  const toast = useToast();
  const pinnedIndices = useMemo(() => {
    const out: number[] = [];
    if (activeQuestionCallId) {
      for (let i = 0; i < projectedRows.length; i += 1) {
        const r = projectedRows[i]!.row;
        if (r.kind === "tool" && r.step.callId === activeQuestionCallId) out.push(i);
      }
    }
    return out;
  }, [activeQuestionCallId, projectedRows]);
  const virt = useChatTimelineVirtualWindow({ entries: projectedRows, scopeKey: scopePrefix, isVisible, isTailSegment, pinnedIndices });

  const renderProjectedRow = (idx: number) => {
    const entry = projectedRows[idx]!;
    const row = entry.row;
    const isTail = !agentErrored && entry.isOriginTailPart && turn?.owner === entry.originRow;
    const isSingleTail = idx === lastContentIdx;
    const canAnimateTail = Boolean(isVisible && isTailSegment && isSingleTail);
    const rowStreamKey = scopePrefix ? `${scopePrefix}:${row.id}` : row.id;
    switch (row.kind) {
      case "peer":
        return <PeerMessageRow key={entry.key} row={row} origin={agentKey} renderBody={(text) => <RichMarkdown text={text} onOpenFile={onOpenFile} />} />;
      case "user":
        return (
          <div key={entry.key} data-chat-pos={row.pos} data-turn-row-id={row.id} className="bubble-row user">
            <UserRowItem row={row} agentKey={agentKey} deviceId={deviceId} cwd={cwd} isWorking={isWorking} onOpenFile={onOpenFile} onRewindToMessage={onRewindToMessage} />
          </div>
        );
      case "assistant":
        return (
          <AssistantRowItem key={entry.key} row={row} projectedMeta={entry.projectedMeta} isLiveTail={isTail} turnActive={isTail}
            animateFromStart={canAnimateTail && isTail && effectiveFreshIds.has(row.id)} isVisible={isVisible} streamKey={rowStreamKey}
            agentKey={agentKey} deviceId={deviceId} cwd={cwd} onOpenFile={onOpenFile} turnDiff={turnDiffByAnchorRow.get(row.id)} />
        );
      case "tool":
        return (
          <ToolStepItem key={entry.key} step={row.step} sub={subsByCall.get(row.step.callId)} agentKey={agentKey} deviceId={deviceId} cwd={cwd}
            activeQuestionCallId={activeQuestionCallId} turnActive={isTail} projectedQuestion={entry.projectedQuestion} projectedStatus={entry.projectedStatus}
            onOpenSub={onOpenSub} onOpenSubAside={onOpenSubAside} onOpenFile={onOpenFile} standalone pos={row.pos} />
        );
      case "activity_group": {
        const groupDiff = turnDiffByAnchorRow.get(row.id);
        return (
          <div key={entry.key}>
            <ActivityGroupItem turnStartedAt={isTail ? turn?.startedAt : undefined} row={row} isWorking={isTail && isVisible} isLiveTail={isTail}
              turnActive={isTail} isVisible={isVisible} scopeKey={scopePrefix} freshLiveIds={canAnimateTail && effectiveWorking ? effectiveFreshIds : undefined}
              activeQuestionCallId={activeQuestionCallId} subsByCall={subsByCall} agentKey={agentKey} deviceId={deviceId} cwd={cwd}
              onOpenSub={onOpenSub} onOpenSubAside={onOpenSubAside} onOpenFile={onOpenFile} />
            {groupDiff?.hasChanges ? <div style={{ paddingLeft: 4, marginTop: 4 }}><TurnDiffBadgeWithDrawer summary={groupDiff} onOpenFile={onOpenFile} /></div> : null}
          </div>
        );
      }
      case "thinking":
        return (
          <ThinkingRowItem turnStartedAt={isTail ? turn?.startedAt : undefined} key={row.id} row={row} isLive={isTail} turnActive={isTail}
            animateFromStart={canAnimateTail && isTail && effectiveFreshIds.has(row.id)} isVisible={isVisible} scopeKey={scopePrefix}
            streamKey={rowStreamKey} agentKey={agentKey} onOpenFile={onOpenFile} />
        );
      case "system":
        return (
          <details key={row.id} data-chat-pos={row.pos} data-event-id={row.id} className="t3-inline-thought">
            <summary><Info size={12} /><span>{row.summary}</span></summary>
            <div className="t3-thought-detail">{row.text}</div>
          </details>
        );
      case "command_result":
        return (
          <CommandResultCard key={row.id} command={row.command} text={row.text} isError={row.isError} panelState={row.panelState}
            ts={row.ts} pos={row.pos} onSwitchToTerminal={onSwitchToTerminal} onDismissPanel={onDismissCommandPanel} />
        );
      case "compact_notice":
        return <div key={row.id} data-chat-pos={row.pos} data-event-id={row.id} className="chat-compact-sep" title={fullTimeTitle(row.ts, row.pos)}><span>{row.summary}</span></div>;
      case "session_reset":
        return (
          <div key={row.id} data-chat-pos={row.pos} data-event-id={row.id} className="chat-compact-sep" title={fullTimeTitle(row.ts, row.pos)}>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}><Eraser size={12} /><span>{row.summary}</span></span>
          </div>
        );
      case "model_switch":
        return (
          <div key={row.id} data-chat-pos={row.pos} data-event-id={row.id} className="chat-model-switch-sep" title={fullTimeTitle(row.ts, row.pos)}>
            <span className="chat-model-switch-pill"><Cpu size={12} /><span className="truncate">{row.label}</span>{row.ts > 0 ? <span className="chat-model-switch-time">{clockStr(row.ts)}</span> : null}</span>
          </div>
        );
      case "deliverable":
        return <ChatDeliverableList key={entry.key} items={[row.item]} deviceId={deviceId} agentKey={agentKey} cwd={cwd} onOpenFile={onOpenFile ? (target) => onOpenFile(target) : undefined} onSendPrompt={onSendPrompt ? (text) => onSendPrompt(text) : undefined} />;
      case "turn_end":
        return null;
    }
  };

  if (!virt.window.virtualized) {
    return (
      <RemoteLinkScope deviceId={deviceId} agentKey={agentKey} sessionScopeKey={scopePrefix} notify={toast} visible={isVisible}>
        {projectedRows.map((_, idx) => renderProjectedRow(idx))}
      </RemoteLinkScope>
    );
  }
  const visibleIndices: number[] = [];
  for (let i = virt.window.startIndex; i <= virt.window.endIndex; i += 1) visibleIndices.push(i);
  const pinnedBefore = virt.window.extraPinnedIndices.filter((i) => i < virt.window.startIndex);
  const pinnedAfter = virt.window.extraPinnedIndices.filter((i) => i > virt.window.endIndex);
  return (
    <RemoteLinkScope deviceId={deviceId} agentKey={agentKey} sessionScopeKey={scopePrefix} notify={toast} visible={isVisible}>
      <div ref={virt.containerRef} className="chat-virtual-window" data-testid="chat-timeline-virtual-window" data-virtual-total={projectedRows.length} data-virtual-start={virt.window.startIndex} data-virtual-end={virt.window.endIndex} style={{ display: "flex", flexDirection: "column", gap: "inherit", width: "100%" }}>
        {pinnedBefore.map((idx) => renderProjectedRow(idx))}
        {virt.window.topSpacerPx > 0 ? <div data-virtual-spacer="top" aria-hidden="true" style={{ height: virt.window.topSpacerPx, flex: "none" }} /> : null}
        {visibleIndices.map((idx) => (
          <VirtualTimelineRowSlot key={projectedRows[idx]!.key} rowKey={projectedRows[idx]!.key} index={idx} onMeasure={virt.measureRow}>{renderProjectedRow(idx)}</VirtualTimelineRowSlot>
        ))}
        {virt.window.bottomSpacerPx > 0 ? <div data-virtual-spacer="bottom" aria-hidden="true" style={{ height: virt.window.bottomSpacerPx, flex: "none" }} /> : null}
        {pinnedAfter.map((idx) => renderProjectedRow(idx))}
      </div>
    </RemoteLinkScope>
  );
}, sameTimelineProps);
