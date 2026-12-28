import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject, type PointerEvent as ReactPointerEvent } from "react";
import {
  AppWindow,
  ChevronUp,
  Compass,
  ExternalLink,
  FileCode2,
  FolderSearch,
  Globe,
  Layers,
  LayoutGrid,
  Maximize2,
  Minimize2,
  MousePointer,
  PanelTop,
  Rows3,
  X,
} from "lucide-react";
import type { Agent, EgoSpacePhase, PortalFramePayload, PortalItem } from "@herdr-pocket/protocol";
import { detectPlatform, isTauri } from "../lib/bridge";
import { subscribeSecondTick } from "../lib/energyClock";
import { decodeBase64Fast } from "../lib/filePreview";
import {
  FLOATING_DOCK_WORKSPACE_KEY,
  clearFloatingPortalLayer,
  sharedDockOffset,
  countTotalActiveFloatingOverlays,
  floatingDockStore,
  setAgentFloatingTucked,
  tuckAll,
  updateFloatingPortalLayer,
} from "../lib/floatingDock";
import { resolveHtmlPreview, type HtmlPreview } from "../lib/htmlPreview";
import { ensureLocalHostDeviceId, useLocalHostDeviceId } from "../lib/fonts";
import { native } from "../lib/native";
import { rpcCall } from "../lib/relay";
import {
  capturePortalFrameOnce,
  closePortalSurface,
  computeContainedRect,
  filterVisiblePortalItems,
  formatPortalDisplayTitle,
  formatPortalTooltipTitle,
  isLoopbackPortalUrl,
  makePortalKey,
  portalStore,
  resolvePortalTransport,
  selectPortalFrame,
  selectPortalHeartbeat,
  selectPortalOpenSeq,
  selectPortalOpenedAt,
  sendPortalInput,
  subscribeAgentPortalUpdates,
  subscribePortalFrames,
  subscribePortalFrameDirect,
} from "../lib/portalClient";
import { allAgents, liveStore, lookupAgentByKey, settingsStore } from "../lib/store";
import { openPortalTab, openWebTab, shellStore, tabLeaves } from "../shell/shellStore";
import { createLatestFrameQueue } from "../lib/previewFrames";
import { computePortalFrameRect, resolvePortalFrameLayoutDims, type ContainedFrameRect } from "../lib/portalStageCoords";
import { AiBrowserCursorOverlay } from "./AiBrowserCursorOverlay";
import { PORTAL_STAGE_RECHECK_EVENT } from "./PortalRemoteStage";
import {
  animatePipFlip,
  cancelActivePipMotion,
  PIP_COLLAPSE_DURATION_MS,
  PIP_COLLAPSE_EASING,
  PIP_EXPAND_DURATION_MS,
  PIP_EXPAND_EASING,
  type PipRectLike,
} from "../lib/pipMotion";
import { PocketButton, PocketIconButton, PocketHintButton, PocketTooltip } from "./PocketUI";

type ResizeDir = "n" | "s" | "e" | "w" | "nw" | "ne" | "sw" | "se";
type LocalScreenPerm = "granted" | "denied" | "notDetermined" | "unknown";

function normalizeLocalScreenPerm(raw: string | undefined): LocalScreenPerm {
  if (raw === "granted" || raw === "denied" || raw === "notDetermined") return raw;
  return "unknown";
}

const useIsomorphicLayoutEffect = typeof document !== "undefined" ? useLayoutEffect : useEffect;
const PIP_MIN_W = 188;
const PIP_MAX_W = 880;
const PIP_MIN_H = 144;
const PIP_MAX_H = 680;
const PIP_MARGIN = 10;
const PIP_DEFAULT_W = 328;
const PIP_DEFAULT_H = 224;
/** Right-edge tolerance (px) to decide whether a split pane shares `.v3-main`'s right edge with AiBrowserFloatingPiP. */
const AIB_RIGHT_EDGE_OVERLAP_TOLERANCE_PX = 48;
const PIP_BITMAP_CACHE_MAX = 8;
const PIP_FAN_STEP_Y = 34;
const PIP_FAN_STEP_X = 8;
const PIP_IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif|svg|bmp|ico|avif)$/i;

interface PipBox {
  x: number | null;
  y: number | null;
  w: number;
  h: number;
}

function clampPipSize(w: number, h: number, parentW?: number, parentH?: number): { w: number; h: number } {
  const boundW = parentW && parentW > 0 ? parentW : typeof window !== "undefined" ? window.innerWidth : PIP_MAX_W;
  const boundH = parentH && parentH > 0 ? parentH : typeof window !== "undefined" ? window.innerHeight : PIP_MAX_H;
  const minW = Math.min(PIP_MIN_W, Math.max(116, boundW - PIP_MARGIN * 2));
  const minH = Math.min(PIP_MIN_H, Math.max(100, boundH - PIP_MARGIN * 2));
  const maxW = Math.min(PIP_MAX_W, Math.max(minW, boundW - PIP_MARGIN * 2));
  const maxH = Math.min(PIP_MAX_H, Math.max(minH, boundH - PIP_MARGIN * 2));
  return {
    w: Math.round(Math.max(minW, Math.min(maxW, w))),
    h: Math.round(Math.max(minH, Math.min(maxH, h))),
  };
}

function clampPipPos(x: number, y: number, w: number, h: number, parentW?: number, parentH?: number): { x: number; y: number } {
  const vw = parentW && parentW > 0 ? parentW : typeof window !== "undefined" ? window.innerWidth : 1200;
  const vh = parentH && parentH > 0 ? parentH : typeof window !== "undefined" ? window.innerHeight : 800;
  const maxX = Math.max(PIP_MARGIN, vw - w - PIP_MARGIN);
  const maxY = Math.max(PIP_MARGIN, vh - h - PIP_MARGIN);
  return {
    x: Math.round(Math.max(PIP_MARGIN, Math.min(maxX, x))),
    y: Math.round(Math.max(PIP_MARGIN, Math.min(maxY, y))),
  };
}

function egoPhaseMeta(phase: EgoSpacePhase): { label: string; shortLabel: string; cls: string } {
  switch (phase) {
    case "handoff":
      return { label: "等你接管", shortLabel: "等你", cls: "is-handoff" };
    case "user":
      return { label: "已移交", shortLabel: "接管", cls: "is-user" };
    case "finished":
      return { label: "已完成", shortLabel: "完成", cls: "is-idle" };
    case "idle":
      return { label: "空间就绪", shortLabel: "就绪", cls: "is-idle" };
    default:
      return { label: "AI 操作中", shortLabel: "AI", cls: "is-running" };
  }
}

function compactTransportLabel(kind: string): string {
  if (kind === "local" || kind === "mapped-tcp-p2p" || kind === "native-udp-p2p") return "直连";
  if (kind === "lan-p2p" || kind === "vpn-p2p" || kind === "webrtc-p2p") return "P2P";
  return "中继";
}

function portalIcon(item: Pick<PortalItem, "kind" | "egoSpace">) {
  if (item.egoSpace) return <Compass size={13} />;
  switch (item.kind) {
    case "browser":
      return <Globe size={13} />;
    case "window":
      return <AppWindow size={13} />;
    case "reveal":
      return <FolderSearch size={13} />;
    default:
      return <FileCode2 size={13} />;
  }
}

async function decodePreview(frame: PortalFramePayload): Promise<ImageBitmap | HTMLImageElement> {
  const bytes = frame.rawBytes?.byteLength ? frame.rawBytes : decodeBase64Fast(frame.data);
  const blob = new Blob([bytes as Uint8Array<ArrayBuffer>], { type: frame.mime });
  if (typeof createImageBitmap === "function") {
    try { return await createImageBitmap(blob); } catch { /* WebKit may require the image decoder. */ }
  }
  const image = new Image();
  const url = URL.createObjectURL(blob);
  try {
    image.src = url;
    await image.decode();
    return image;
  } finally {
    URL.revokeObjectURL(url);
  }
}

function putBitmapCache(
  cache: Map<string, ImageBitmap | HTMLImageElement>,
  portalId: string,
  src: ImageBitmap | HTMLImageElement,
): void {
  const prev = cache.get(portalId);
  if (prev && prev !== src && "close" in prev && typeof prev.close === "function") {
    prev.close();
  }
  cache.delete(portalId);
  cache.set(portalId, src);
  while (cache.size > PIP_BITMAP_CACHE_MAX) {
    const oldestKey = cache.keys().next().value;
    if (!oldestKey) break;
    const evicted = cache.get(oldestKey);
    cache.delete(oldestKey);
    if (evicted && "close" in evicted && typeof evicted.close === "function") {
      evicted.close();
    }
  }
}

interface PortalMiniCardProps {
  item: PortalItem;
  contextAgent?: Agent | null;
  visible: boolean;
  collapsed?: boolean;
  isActive: boolean;
  inDeckBack?: boolean;
  cardNumber?: number;
  stackCount?: number;
  fps?: number;
  maxWidth?: number;
  quality?: number;
  bitmapCacheRef: MutableRefObject<Map<string, ImageBitmap | HTMLImageElement>>;
  onStartHeaderDrag?: (e: ReactPointerEvent<HTMLDivElement>) => void;
  onFocusCard?: () => void;
  onToggleCollapse?: () => void;
  onTuckToHeader?: () => void;
  onTuckAll?: () => void;
  onDockToTab?: () => void;
  onExpandPortal: (portalId: string, hostId: string) => void;
  onClosePortal: (portalId: string, hostId: string) => void;
}

function PortalMiniCard({
  item,
  contextAgent,
  visible,
  collapsed = false,
  isActive,
  inDeckBack = false,
  cardNumber,
  stackCount = 1,
  fps = 24,
  maxWidth = 960,
  quality = 58,
  bitmapCacheRef,
  onStartHeaderDrag,
  onFocusCard,
  onToggleCollapse,
  onTuckToHeader,
  onTuckAll,
  onDockToTab,
  onExpandPortal,
  onClosePortal,
}: PortalMiniCardProps) {
  const frame = portalStore.use((s) => selectPortalFrame(s, item.hostId, item.id));
  const heartbeat = portalStore.use((s) => selectPortalHeartbeat(s, item.hostId, item.id));
  const agentsMap = liveStore.use((s) => s.agents);
  liveStore.use((s) => s.direct);
  const localHostId = useLocalHostDeviceId();
  const isTauriApp = isTauri();
  const [, setTransportTick] = useState(0);

  // Never auto-enable mouse forwarding in floating PiP: same-host window portals would warp the user's own cursor away.
  const [directControl, setDirectControl] = useState(false);
  const [htmlPreview, setHtmlPreview] = useState<(HtmlPreview & { key: string }) | null>(null);
  const [imgPreview, setImgPreview] = useState<{ portalId: string; dataUri: string } | null>(null);
  const [textPreview, setTextPreview] = useState<{ portalId: string; text: string } | null>(null);
  const [pipFps, setPipFps] = useState(0);

  const previewRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const latestSourceRef = useRef<ImageBitmap | HTMLImageElement | null>(null);
  const [stageRect, setStageRect] = useState<ContainedFrameRect | null>(null);
  const canPreview = Boolean(item.canInteract || item.egoSpace?.pagePreview);
  const pipDragBtnRef = useRef<"left" | "right" | "middle" | null>(null);
  const pipMoveInFlightRef = useRef(false);
  const pipLastMoveAtRef = useRef(0);
  const pipPendingMoveRef = useRef<{ nx: number; ny: number; action: "move" | "drag"; button: "left" | "right" | "middle" } | null>(null);
  const pipWheelInFlightRef = useRef(false);
  const pipPendingWheelRef = useRef<{ nx: number; ny: number; deltaX: number; deltaY: number } | null>(null);

  const resolvedAgentKey = item.agentKey ?? contextAgent?.key;
  const resolvedAgent = useMemo(() => {
    if (contextAgent && (!resolvedAgentKey || contextAgent.key === resolvedAgentKey)) return contextAgent;
    if (resolvedAgentKey) return lookupAgentByKey(agentsMap, resolvedAgentKey);
    return allAgents(agentsMap).find((a) => a.deviceId === item.hostId);
  }, [agentsMap, contextAgent, item.hostId, resolvedAgentKey]);

  const itemCompositeKey = makePortalKey(item.hostId, item.id);
  useEffect(() => {
    if (!visible || collapsed || !canPreview) return;
    if (fps <= 0) {
      if (!bitmapCacheRef.current.has(itemCompositeKey) && !selectPortalFrame(portalStore.get(), item.hostId, item.id)) {
        void capturePortalFrameOnce(item.hostId, item.id, { maxWidth, quality }).catch(() => {});
      }
      return;
    }
    return subscribePortalFrames(item.hostId, item.id, { fps, maxWidth, quality, allowVideoCodecs: false });
  }, [bitmapCacheRef, collapsed, fps, canPreview, item.hostId, item.id, item.windowId, itemCompositeKey, maxWidth, quality, visible]);

  useEffect(() => {
    if (!visible || collapsed) return;
    return subscribeSecondTick(() => setTransportTick((n) => n + 1));
  }, [collapsed, item.id, visible]);

  const htmlPath = item.kind === "html" ? item.targetPath : undefined;
  const htmlKey = htmlPath && JSON.stringify([item.hostId, item.id, htmlPath, resolvedAgentKey, resolvedAgent?.cwd, item.size]);
  useEffect(() => {
    if (!htmlPath || !htmlKey) {
      setHtmlPreview(null);
      return;
    }
    if (!visible || collapsed || htmlPreview?.key === htmlKey) return;
    let alive = true;
    void (async () => {
      const local = isTauriApp && (localHostId || await ensureLocalHostDeviceId()) === item.hostId;
      if (!alive) return;
      const result = await resolveHtmlPreview({
        local: local ? () => native.localHtmlPreview(htmlPath, resolvedAgent?.cwd) : undefined,
        bundle: () => rpcCall(item.hostId, "portal.bundleHtml", {
          agent: resolvedAgentKey, path: htmlPath, cwd: resolvedAgent?.cwd,
        }),
        register: native.available() ? native.registerMemHtmlPreview : undefined,
      });
      if (alive) setHtmlPreview({ ...result, key: htmlKey });
    })();
    return () => { alive = false; };
  }, [collapsed, htmlKey, htmlPath, htmlPreview?.key, isTauriApp, item.hostId, localHostId, resolvedAgent?.cwd, resolvedAgentKey, visible]);

  const isInlineImageFile =
    item.kind === "file" && Boolean(item.targetPath && (PIP_IMAGE_EXT_RE.test(item.targetPath) || item.mime?.startsWith("image/")));

  useEffect(() => {
    const uri = imgPreview?.dataUri;
    if (!uri?.startsWith("blob:")) return;
    return () => {
      URL.revokeObjectURL(uri);
    };
  }, [imgPreview?.dataUri]);

  useEffect(() => {
    if (!isInlineImageFile) {
      setImgPreview(null);
      return;
    }
    if (!visible || collapsed || !item.targetPath) return;
    if (imgPreview?.portalId === item.id && imgPreview.dataUri) return;
    let alive = true;
    const targetPath = item.targetPath;
    const maxImageBytes = 32 * 1024 * 1024;
    const chunkBytes = 1024 * 1024;
    void (async () => {
      try {
        const first = await rpcCall(item.hostId, "files.readChunk", {
          ...(resolvedAgentKey ? { agent: resolvedAgentKey } : {}),
          path: targetPath,
          offset: 0,
          length: chunkBytes,
        });
        if (!alive || !first?.base64) return;
        const mime = first.mime || item.mime || "image/png";
        if (first.eof) {
          setImgPreview({ portalId: item.id, dataUri: `data:${mime};base64,${first.base64}` });
          return;
        }
        const parts: BlobPart[] = [];
        const firstBytes = decodeBase64Fast(first.base64);
        const firstCopy = new Uint8Array(firstBytes.byteLength);
        firstCopy.set(firstBytes);
        parts.push(firstCopy.buffer);
        let chunkOff = first.offset + first.bytes;
        let eof: boolean = first.eof;
        while (!eof && chunkOff < maxImageBytes) {
          if (!alive) return;
          const next = await rpcCall(item.hostId, "files.readChunk", {
            ...(resolvedAgentKey ? { agent: resolvedAgentKey } : {}),
            path: targetPath,
            offset: chunkOff,
            length: chunkBytes,
          });
          if (!alive) return;
          if (!next?.bytes || !next.base64) break;
          const nextOff = next.offset + next.bytes;
          if (nextOff <= chunkOff) break;
          const bytes = decodeBase64Fast(next.base64);
          const copy = new Uint8Array(bytes.byteLength);
          copy.set(bytes);
          parts.push(copy.buffer);
          chunkOff = nextOff;
          eof = next.eof;
        }
        if (!alive) return;
        if (!eof) {
          setImgPreview(null);
          return;
        }
        const blobUrl = URL.createObjectURL(new Blob(parts, { type: mime }));
        if (!alive) {
          URL.revokeObjectURL(blobUrl);
          return;
        }
        setImgPreview({ portalId: item.id, dataUri: blobUrl });
      } catch {
        if (alive) setImgPreview(null);
      }
    })();
    return () => {
      alive = false;
    };
  }, [collapsed, imgPreview?.dataUri, imgPreview?.portalId, isInlineImageFile, item.hostId, item.id, item.mime, item.targetPath, resolvedAgentKey, visible]);

  const isInlineTextFile = item.kind === "file" && !isInlineImageFile;

  useEffect(() => {
    if (!isInlineTextFile) {
      setTextPreview(null);
      return;
    }
    if (!visible || collapsed || !item.targetPath) return;
    if (textPreview?.portalId === item.id && textPreview.text) return;
    let alive = true;
    void rpcCall(item.hostId, "files.read", {
      agent: resolvedAgentKey ?? "",
      path: item.targetPath,
      maxBytes: 4096,
    })
      .then((res) => {
        if (!alive || !res?.text) return;
        setTextPreview({ portalId: item.id, text: res.text.slice(0, 1200) });
      })
      .catch(() => {
        if (alive) setTextPreview(null);
      });
    return () => {
      alive = false;
    };
  }, [collapsed, isInlineTextFile, item.hostId, item.id, item.targetPath, resolvedAgentKey, textPreview?.portalId, textPreview?.text, visible]);

  const isSameLocalHost = Boolean(isTauriApp && localHostId && item.hostId === localHostId);
  const isLocalMacPortal = Boolean(isTauriApp && detectPlatform() === "macos" && isSameLocalHost);
  const [localScreenPerm, setLocalScreenPerm] = useState<LocalScreenPerm>("unknown");
  const streamErrorRef = useRef(item.streamError);
  streamErrorRef.current = item.streamError;

  useEffect(() => {
    if (!isLocalMacPortal) {
      setLocalScreenPerm("unknown");
      return;
    }
    let alive = true;
    const syncPerms = () => {
      void native
        .getPermissions()
        .then((p) => {
          if (!alive) return;
          const next = normalizeLocalScreenPerm(p?.screenRecording);
          setLocalScreenPerm(next);
          if (next === "granted" && streamErrorRef.current) {
            void capturePortalFrameOnce(item.hostId, item.id).catch(() => {});
          }
        })
        .catch(() => {});
    };
    syncPerms();
    const off = native.onPermissionsChanged((p) => {
      if (!alive) return;
      const next = normalizeLocalScreenPerm(p?.screenRecording);
      setLocalScreenPerm(next);
      if (next === "granted" && streamErrorRef.current) {
        void capturePortalFrameOnce(item.hostId, item.id).catch(() => {});
      }
    });
    const onFocus = () => {
      syncPerms();
    };
    window.addEventListener("focus", onFocus);
    return () => {
      alive = false;
      off();
      window.removeEventListener("focus", onFocus);
    };
  }, [isLocalMacPortal, item.hostId, item.id]);

  const needsMacScreenPerm = Boolean(
    isLocalMacPortal &&
      localScreenPerm !== "granted" &&
      item.streamError &&
      /屏幕录制|抓屏权限|screen_recording/i.test(item.streamError),
  );

  const hasStreamFrame = Boolean(canPreview && frame && (frame.rawBytes?.byteLength || frame.data));

  useEffect(() => {
    const el = previewRef.current;
    const canvas = canvasRef.current;
    if (!visible || collapsed || !hasStreamFrame || !el || !canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    let width = 0, height = 0, imageWidth = 0, imageHeight = 0;
    let rect: ContainedFrameRect;
    let lastSeq = -1;
    let latestFrameMeta: PortalFramePayload | undefined = frame;
    const samples: number[] = [];
    latestSourceRef.current = bitmapCacheRef.current.get(itemCompositeKey) ?? null;
    const draw = () => {
      const src = latestSourceRef.current;
      if (!src || !width || !height) return;
      const layoutDims = resolvePortalFrameLayoutDims(latestFrameMeta, {
        width: src.width,
        height: src.height,
      });
      if (imageWidth !== layoutDims.width || imageHeight !== layoutDims.height) {
        imageWidth = layoutDims.width;
        imageHeight = layoutDims.height;
        rect = computePortalFrameRect({ stageWidth: width, stageHeight: height, contentWidth: imageWidth, contentHeight: imageHeight });
        setStageRect(rect);
      }
      ctx.clearRect(0, 0, width, height);
      ctx.drawImage(src, rect.left, rect.top, rect.width, rect.height);
    };
    const resize = () => {
      const box = el.getBoundingClientRect();
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      if (width === box.width && height === box.height && canvas.width === Math.round(width * dpr)) return;
      width = box.width;
      height = box.height;
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.imageSmoothingQuality = "high";
      imageWidth = 0;
      draw();
    };
    resize();
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(resize) : null;
    observer?.observe(el);
    const queue = createLatestFrameQueue(decodePreview, (decodedFrame, bitmap) => {
      latestFrameMeta = decodedFrame;
      latestSourceRef.current = bitmap;
      putBitmapCache(bitmapCacheRef.current, itemCompositeKey, bitmap);
      draw();
      if (width && height) samples.push(performance.now());
    });
    const off = subscribePortalFrameDirect(item.hostId, item.id, (next) => {
      if (next.portalId !== item.id || next.seq === lastSeq || (!next.data && !next.rawBytes?.byteLength)) return;
      lastSeq = next.seq;
      queue.push(next);
    });
    // Count completed paints over one second. Refresh only the badge twice a second.
    const second = 1_000;
    const timer = setInterval(() => {
      const cutoff = performance.now() - second;
      while (samples.length && samples[0]! <= cutoff) samples.shift();
      setPipFps(samples.length);
    }, second / 2);
    return () => {
      off();
      queue.stop();
      observer?.disconnect();
      clearInterval(timer);
      latestSourceRef.current = null;
      setStageRect(null);
      setPipFps(0);
    };
  }, [bitmapCacheRef, collapsed, hasStreamFrame, item.hostId, item.id, visible]);

  const activeHtml = htmlPreview?.key === htmlKey ? htmlPreview : null;
  const activeImg = imgPreview?.portalId === item.id ? imgPreview : null;
  const activeText = textPreview?.portalId === item.id ? textPreview : null;
  const safeExternalUrl =
    item.url && /^https?:\/\//i.test(item.url) && (isSameLocalHost || !isLoopbackPortalUrl(item.url))
      ? item.url
      : null;
  const openUrl = safeExternalUrl ?? (activeHtml?.url ?? null);
  const allowDirectControlToggle = Boolean(item.canInteract && !item.egoSpace?.pagePreview && !(isSameLocalHost && item.kind === "window"));
  const canDirectControl = Boolean(allowDirectControlToggle && directControl && hasStreamFrame && !item.streamError && !needsMacScreenPerm);
  const transport = resolvePortalTransport(item.hostId, localHostId, frame);
  const p2pLabel = pipFps >= 2 && !heartbeat?.idle ? `${transport.label} · ${pipFps}fps` : transport.label;
  const p2pShortLabel = compactTransportLabel(transport.kind);
  const egoSpace = item.egoSpace;
  const expandLabel = egoSpace?.pagePreview ? "放大预览 · 只读" : egoSpace && !canPreview ? "查看空间详情" : "放大进入交互操作";
  const egoPhase = egoSpace ? egoPhaseMeta(egoSpace.phase) : null;
  const egoSummaryText = egoSpace
    ? [egoSpace.activeTabTitle, egoSpace.lastAction].filter(Boolean).join(" · ") || item.url || "EG 浏览器空间"
    : "";

  const clientToPipNormalized = (clientX: number, clientY: number) => {
    const el = previewRef.current;
    if (!el) return { nx: 0.5, ny: 0.5 };
    const r = el.getBoundingClientRect();
    const imgW = frame?.width ?? item.width ?? 1280;
    const imgH = frame?.height ?? item.height ?? 800;
    const { drawLeft, drawTop, drawW, drawH } = computeContainedRect(r.width, r.height, imgW, imgH);
    const nx = Math.min(1, Math.max(0, (clientX - r.left - drawLeft) / Math.max(1, drawW)));
    const ny = Math.min(1, Math.max(0, (clientY - r.top - drawTop) / Math.max(1, drawH)));
    return { nx, ny };
  };

  const flushPipMove = () => {
    if (pipMoveInFlightRef.current) return;
    const pend = pipPendingMoveRef.current;
    if (!pend) return;
    const now = Date.now();
    const minInterval = transport.isDirect ? 12 : 24;
    if (now - pipLastMoveAtRef.current < minInterval) {
      setTimeout(flushPipMove, minInterval);
      return;
    }
    pipLastMoveAtRef.current = now;
    pipPendingMoveRef.current = null;
    pipMoveInFlightRef.current = true;
    void sendPortalInput(item.hostId, item.id, {
      type: "pointer",
      action: pend.action,
      nx: pend.nx,
      ny: pend.ny,
      button: pend.button,
    })
      .catch(() => {})
      .finally(() => {
        pipMoveInFlightRef.current = false;
        if (pipPendingMoveRef.current) flushPipMove();
      });
  };

  const flushPipWheel = () => {
    if (pipWheelInFlightRef.current) return;
    const pend = pipPendingWheelRef.current;
    if (!pend || (pend.deltaX === 0 && pend.deltaY === 0)) {
      pipPendingWheelRef.current = null;
      return;
    }
    pipPendingWheelRef.current = null;
    pipWheelInFlightRef.current = true;
    void sendPortalInput(item.hostId, item.id, {
      type: "wheel",
      nx: pend.nx,
      ny: pend.ny,
      deltaX: pend.deltaX,
      deltaY: pend.deltaY,
    })
      .catch(() => {})
      .finally(() => {
        pipWheelInFlightRef.current = false;
        if (pipPendingWheelRef.current) flushPipWheel();
      });
  };

  return (
    <div
      className={`session-portal-pip-card-shell${isActive ? " is-active" : ""}${collapsed ? " is-collapsed" : ""}`}
      onMouseDown={(e) => {
        if ((e.target as HTMLElement).closest("button")) return;
        onFocusCard?.();
        if (!canDirectControl || !(e.target as HTMLElement).closest(".session-portal-pip-preview")) {
          e.preventDefault();
        }
      }}
    >
      <div
        className={`session-portal-pip-head${onStartHeaderDrag ? " is-draggable" : ""}`}
        onPointerDown={(e) => {
          if ((e.target as HTMLElement).closest("button")) return;
          onFocusCard?.();
          onStartHeaderDrag?.(e);
        }}
      >
        <div className="session-portal-pip-heading">
          {cardNumber !== undefined && !collapsed && stackCount > 1 ? (
            <span className="session-portal-card-num">{cardNumber}</span>
          ) : null}
          <span className="session-portal-pip-ic">{portalIcon(item)}</span>
          <PocketTooltip label={formatPortalTooltipTitle(item)}>
            <span className="session-portal-pip-title truncate" tabIndex={0}>{formatPortalDisplayTitle(item)}</span>
          </PocketTooltip>
          {egoPhase && !collapsed ? (
            <span className={`session-portal-ego-phase ${egoPhase.cls}`} title={egoPhase.label} aria-label={egoPhase.label}>
              <span className="session-portal-ego-dot" aria-hidden="true" />
              <span>{egoPhase.shortLabel}</span>
            </span>
          ) : null}
          {collapsed && stackCount > 1 ? (
            <span className="session-portal-pip-badge" title={`${stackCount} 个预览窗口`}>+{stackCount - 1}</span>
          ) : !collapsed && (!egoPhase || hasStreamFrame) ? (
            <span className={`session-portal-pip-badge${transport.isDirect ? " is-direct" : ""}`} title={p2pLabel}>
              {p2pShortLabel}
            </span>
          ) : null}
        </div>
        {onDockToTab && !collapsed ? (
          <PocketHintButton
            type="button"
            className="session-portal-pip-btn is-subtle"
            tooltip="在标签页查看全部预览"
            aria-label="统一收入标签页"
            onClick={(e) => {
              e.stopPropagation();
              onDockToTab();
            }}
          >
            <PanelTop size={12} />
          </PocketHintButton>
        ) : null}
        {openUrl && !collapsed ? (
          <PocketHintButton
            type="button"
            className="session-portal-pip-btn is-subtle"
            tooltip="用内置浏览器打开网页"
            aria-label="在内置浏览器标签打开"
            onClick={(e) => {
              e.stopPropagation();
              openWebTab(openUrl, item.title, { spaceKey: shellStore.get().selectedSpace });
            }}
          >
            <ExternalLink size={12} />
          </PocketHintButton>
        ) : null}
        {onTuckAll && !collapsed && !inDeckBack ? (
          <PocketHintButton
            type="button"
            className="session-portal-pip-count-badge"
            tooltip="全部收进顶栏"
            aria-label="全部收起"
            data-testid="session-portal-tuck-all-btn"
            onClick={(e) => {
              e.stopPropagation();
              onTuckAll();
            }}
          >
            全部收起
          </PocketHintButton>
        ) : null}
        {onTuckToHeader && !collapsed && !inDeckBack ? (
          <PocketHintButton
            type="button"
            className="session-portal-pip-btn is-subtle"
            tooltip="收进顶栏"
            aria-label="收入顶栏（不遮挡）"
            data-testid="session-portal-tuck-btn"
            onClick={(e) => {
              e.stopPropagation();
              onTuckToHeader();
            }}
          >
            <Minimize2 size={12} />
          </PocketHintButton>
        ) : null}
        {onToggleCollapse && (collapsed ? (
          <PocketButton
            variant="ghost"
            size="sm"
            className="session-portal-unfold"
            aria-label="展开小窗预览"
            aria-expanded={false}
            onClick={onToggleCollapse}
          >
            展开
          </PocketButton>
        ) : (
          <PocketIconButton size="sm" tooltip="在原处折叠" aria-label="收起成胶囊" onClick={onToggleCollapse}>
            <ChevronUp size={13} />
          </PocketIconButton>
        ))}
        {allowDirectControlToggle && !collapsed && !inDeckBack ? (
          <PocketHintButton
            type="button"
            className={`session-portal-pip-btn is-subtle${directControl ? " is-active" : ""}`}
            tooltip={directControl ? "关闭小窗直控" : "在小窗中直接操作"}
            aria-label={directControl ? "关闭小窗直控" : "开启小窗直控"}
            aria-pressed={directControl}
            onClick={(e) => {
              e.stopPropagation();
              setDirectControl((v) => !v);
            }}
          >
            <MousePointer size={12} />
          </PocketHintButton>
        ) : null}
        {!collapsed && (
          <PocketIconButton
            size="sm"
            className="session-portal-pip-expand-btn"
            tooltip={egoSpace?.pagePreview ? "放大查看（只读）" : expandLabel}
            aria-label={expandLabel}
            onClick={() => onExpandPortal(item.id, item.hostId)}
          >
            <Maximize2 size={12} />
          </PocketIconButton>
        )}
        <PocketHintButton
          type="button"
          className="session-portal-pip-btn"
          tooltip="关闭预览"
          aria-label="关闭浮窗"
          onClick={(e) => {
            e.stopPropagation();
            onClosePortal(item.id, item.hostId);
          }}
        >
          <X size={13} />
        </PocketHintButton>
      </div>

      {!collapsed && egoSpace ? (
        <div className="session-portal-ego-strip">
          {(egoSpace.spaceId !== undefined || egoSpace.pageLabel || (egoSpace.tabCount ?? 0) > 1) ? (
            <span className="session-portal-ego-tags">
              {egoSpace.spaceId !== undefined ? (
                <span className="session-portal-ego-tag mono">#{egoSpace.spaceId}</span>
              ) : null}
              {egoSpace.pageLabel ? (
                <span className="session-portal-ego-tag mono">{egoSpace.pageLabel}</span>
              ) : null}
              {egoSpace.tabCount && egoSpace.tabCount > 1 ? (
                <span className="session-portal-ego-tag">{egoSpace.tabCount} 标签</span>
              ) : null}
            </span>
          ) : null}
          <PocketTooltip label={egoSummaryText}>
            <span className="session-portal-ego-meta truncate" tabIndex={0}>{egoSummaryText}</span>
          </PocketTooltip>
        </div>
      ) : null}

      {!collapsed ? (
        <div
          ref={previewRef}
          role={canDirectControl ? "application" : "button"}
          tabIndex={0}
          className={`session-portal-pip-preview${canDirectControl ? " is-interactive" : ""}`}
          onClick={() => {
            onFocusCard?.();
            if (!canDirectControl && !inDeckBack) onExpandPortal(item.id, item.hostId);
          }}
          onDoubleClick={() => {
            if (inDeckBack) onExpandPortal(item.id, item.hostId);
          }}
          onPointerDown={(e) => {
            onFocusCard?.();
            if (!canDirectControl) return;
            if ((e.target as HTMLElement).closest("button")) return;
            e.preventDefault();
            previewRef.current?.focus();
            e.currentTarget.setPointerCapture?.(e.pointerId);
            const btn: "left" | "right" | "middle" =
              e.button === 2 ? "right" : e.button === 1 ? "middle" : "left";
            pipDragBtnRef.current = btn;
            pipPendingMoveRef.current = null;
            const { nx, ny } = clientToPipNormalized(e.clientX, e.clientY);
            void sendPortalInput(item.hostId, item.id, {
              type: "pointer",
              action: "down",
              nx,
              ny,
              button: btn,
            }).catch(() => {});
          }}
          onPointerMove={(e) => {
            if (!canDirectControl || !pipDragBtnRef.current) return;
            const { nx, ny } = clientToPipNormalized(e.clientX, e.clientY);
            pipPendingMoveRef.current = {
              nx,
              ny,
              action: "drag",
              button: pipDragBtnRef.current,
            };
            flushPipMove();
          }}
          onPointerUp={(e) => {
            if (!canDirectControl) return;
            const btn = pipDragBtnRef.current;
            if (!btn) return;
            pipDragBtnRef.current = null;
            pipPendingMoveRef.current = null;
            const { nx, ny } = clientToPipNormalized(e.clientX, e.clientY);
            void sendPortalInput(item.hostId, item.id, {
              type: "pointer",
              action: "up",
              nx,
              ny,
              button: btn,
            }).catch(() => {});
          }}
          onContextMenu={(e) => {
            if (!canDirectControl) return;
            e.preventDefault();
            const { nx, ny } = clientToPipNormalized(e.clientX, e.clientY);
            void sendPortalInput(item.hostId, item.id, {
              type: "pointer",
              action: "click",
              nx,
              ny,
              button: "right",
            }).catch(() => {});
          }}
          onWheel={(e) => {
            if (!canDirectControl) return;
            e.preventDefault();
            const { nx, ny } = clientToPipNormalized(e.clientX, e.clientY);
            const prev = pipPendingWheelRef.current;
            if (prev) {
              prev.nx = nx;
              prev.ny = ny;
              prev.deltaX += e.deltaX;
              prev.deltaY += e.deltaY;
            } else {
              pipPendingWheelRef.current = { nx, ny, deltaX: e.deltaX, deltaY: e.deltaY };
            }
            flushPipWheel();
          }}
          onKeyDown={(e) => {
            if (canDirectControl) {
              if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "v") return;
              e.preventDefault();
              if (e.key === "Meta" || e.key === "Control" || e.key === "Alt" || e.key === "Shift") return;
              const mods: string[] = [];
              if (e.metaKey) mods.push("meta");
              if (e.ctrlKey) mods.push("ctrl");
              if (e.altKey) mods.push("alt");
              if (e.shiftKey) mods.push("shift");
              if (e.key.length === 1 && mods.length === 0) {
                void sendPortalInput(item.hostId, item.id, { type: "text", text: e.key }).catch(() => {});
              } else {
                void sendPortalInput(item.hostId, item.id, {
                  type: "key",
                  key: e.key,
                  action: "press",
                  ...(mods.length ? { modifiers: mods } : {}),
                }).catch(() => {});
              }
              return;
            }
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              onExpandPortal(item.id, item.hostId);
            }
          }}
        >
          {hasStreamFrame ? (
            <>
              <canvas ref={canvasRef} aria-label={item.title} className="session-portal-pip-img" />
              {stageRect && item.aiBrowserCursor && (
                <AiBrowserCursorOverlay surface="pip" stageRect={stageRect} cursor={item.aiBrowserCursor}
                  ownership={item.aiBrowserOwnership} portalId={item.id} hidden={canDirectControl || !visible} />
              )}
            </>
          ) : activeImg ? (
            <img
              src={activeImg.dataUri}
              alt={item.title}
              className="session-portal-pip-img"
              draggable={false}
            />
          ) : activeHtml && (activeHtml.url || activeHtml.srcDoc) ? (
            <div className="session-portal-pip-framewrap">
              <iframe
                title={item.title}
                className="session-portal-pip-iframe"
                sandbox="allow-scripts"
                tabIndex={-1}
                {...(activeHtml.url ? { src: activeHtml.url } : { srcDoc: activeHtml.srcDoc })}
              />
            </div>
          ) : (
            <div className={`session-portal-pip-card${needsMacScreenPerm ? " is-perm" : ""}`}>
              <div className="session-portal-pip-kind">
                {portalIcon(item)}
                <span>
                  {item.streamError
                    ? "画面捕获受限"
                    : egoSpace
                      ? "EG 浏览器空间状态"
                      : item.kind === "browser"
                        ? "远程浏览器画面"
                        : item.kind === "window"
                          ? "远程桌面窗口"
                          : item.kind === "reveal"
                            ? "已定位到远程目录"
                            : item.kind === "html"
                              ? activeHtml?.message || "正在加载网页…"
                              : "P2P 跨端文件预览"}
                </span>
              </div>
              <div
                className={`session-portal-pip-sub${item.streamError ? " is-err" : " mono truncate"}`}
                title={item.streamError || item.subtitle || item.url || item.targetPath || item.title}
              >
                {item.streamError
                  ? item.streamError
                  : egoSpace
                    ? egoSpace.activeTabTitle || item.url || egoSpace.spaceName
                    : item.highlightName || item.subtitle || item.url || item.targetPath || item.title}
              </div>
              {egoSpace && !item.streamError ? (
                <div className="session-portal-ego-card-row">
                  {egoSpace.lastAction ? (
                    <span className="session-portal-ego-action truncate">{egoSpace.lastAction}</span>
                  ) : null}
                  {egoSpace.profileName ? (
                    <span className="session-portal-ego-tag">{egoSpace.profileName}</span>
                  ) : null}
                </div>
              ) : null}
              {activeText && !item.streamError ? (
                <pre className="session-portal-pip-text mono">{activeText.text}</pre>
              ) : null}
              {needsMacScreenPerm ? (
                <div className="session-portal-pip-card-act">
                  <PocketButton
                    size="sm"
                    variant="primary"
                    onClick={(e) => {
                      e.stopPropagation();
                      void native.openPermissionSettings("screenRecording", true);
                    }}
                  >
                    <ExternalLink size={12} />
                    <span>去授权屏幕录制</span>
                  </PocketButton>
                </div>
              ) : null}
            </div>
          )}
          {needsMacScreenPerm ? null : canDirectControl ? (
            <button
              type="button"
              className="session-portal-pip-expand-chip"
              onClick={(e) => {
                e.stopPropagation();
                onExpandPortal(item.id, item.hostId);
              }}
            >
              放大
            </button>
          ) : (
            <span className="session-portal-pip-overlay">
              {inDeckBack
                ? "点击置顶查看 · 双击放大"
                : egoSpace && (egoSpace.pagePreview || !canPreview)
                  ? expandLabel
                  : "点击放大并交互操作"}
            </span>
          )}
        </div>
      ) : null}
    </div>
  );
}

export function SessionPortalPiP({
  agent,
  hostIds,
  agentKeys,
  visible = true,
  mode = "chat",
  excludeAiBrowser = false,
  onExpandPortal,
}: {
  agent?: Agent | null;
  hostIds?: string[];
  agentKeys?: string[];
  visible?: boolean;
  mode?: "chat" | "term";
  /** Excludes AI browser portals already surfaced by the workspace-level `AiBrowserFloatingPiP`. */
  excludeAiBrowser?: boolean;
  onExpandPortal: (portalId: string, hostId: string) => void;
}) {
  const itemsByKey = portalStore.use((s) => s.itemsByKey);
  const dismissedByKey = portalStore.use((s) => s.dismissedByKey);
  const manualByKey = portalStore.use((s) => s.manualByKey);
  const openSeqByKey = portalStore.use((s) => s.openSeqByKey);
  const openedAtByKey = portalStore.use((s) => s.openedAtByKey);
  const localHostId = useLocalHostDeviceId();
  const isTauriApp = isTauri();

  const effectiveHostIds = useMemo(() => {
    const set = new Set<string>();
    if (agent?.deviceId) set.add(agent.deviceId);
    if (hostIds) {
      for (const hid of hostIds) {
        if (hid) set.add(hid);
      }
    }
    return [...set];
  }, [agent?.deviceId, hostIds]);

  const effectiveAgentKeys = useMemo(() => {
    const set = new Set<string>();
    if (agentKeys) {
      for (const k of agentKeys) {
        if (k) set.add(k);
      }
    } else if (agent?.key) {
      set.add(agent.key);
    }
    return [...set];
  }, [agent?.key, agentKeys]);

  const items = useMemo(() => {
    if (effectiveHostIds.length === 0) return [];
    const sortStable = (arr: PortalItem[]) =>
      arr.sort(
        (a, b) =>
          (openedAtByKey[makePortalKey(b.hostId, b.id)] ?? b.updatedAt) -
            (openedAtByKey[makePortalKey(a.hostId, a.id)] ?? a.updatedAt) ||
          a.id.localeCompare(b.id),
      );

    const maybeExcludeAi = (arr: PortalItem[]) =>
      excludeAiBrowser ? arr.filter((it) => !it.aiBrowserSpaceId && !it.computerUse) : arr;

    if (effectiveHostIds.length === 1 && effectiveAgentKeys.length <= 1 && agent) {
      return maybeExcludeAi(
        filterVisiblePortalItems({
          itemsById: itemsByKey,
          dismissedIds: dismissedByKey,
          dismissedByKey,
          manualIds: manualByKey,
          manualByKey,
          openedAtById: openedAtByKey,
          openedAtByKey,
          agent,
          isTauriApp,
          localHostId,
        }),
      );
    }

    if (effectiveAgentKeys.length === 0) return [];
    const matched = new Map<string, PortalItem>();
    for (const hid of effectiveHostIds) {
      for (const aKey of effectiveAgentKeys) {
        for (const it of filterVisiblePortalItems({
          itemsById: itemsByKey,
          dismissedIds: dismissedByKey,
          dismissedByKey,
          manualIds: manualByKey,
          manualByKey,
          openedAtById: openedAtByKey,
          openedAtByKey,
          agent: { deviceId: hid, key: aKey },
          isTauriApp,
          localHostId,
        })) {
          matched.set(makePortalKey(it.hostId, it.id), it);
        }
      }
    }
    return sortStable(maybeExcludeAi([...matched.values()]));
  }, [agent, dismissedByKey, effectiveAgentKeys, effectiveHostIds, excludeAiBrowser, isTauriApp, itemsByKey, localHostId, manualByKey, openedAtByKey]);

  const preferredMode = settingsStore.use((s) => s.portalDisplayMode);
  const initialLayout: "fan" | "tile" | "cascade" = preferredMode === "collapsed" ? "fan" : preferredMode;

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [hoveredBackIdx, setHoveredBackIdx] = useState<number | null>(null);
  const [stackLayout, setStackLayout] = useState<"fan" | "tile" | "cascade">(initialLayout);
  const [collapsed, setCollapsed] = useState<boolean>(preferredMode === "collapsed");
  const [box, setBox] = useState<PipBox>({ x: null, y: null, w: PIP_DEFAULT_W, h: PIP_DEFAULT_H });
  const [parentDims, setParentDims] = useState<{ w: number; h: number } | null>(null);
  const [sharesMainRightEdge, setSharesMainRightEdge] = useState<boolean>(true);
  const [gesture, setGesture] = useState<"idle" | "drag" | "resize">("idle");
  const rootRef = useRef<HTMLDivElement | null>(null);
  const bitmapCacheRef = useRef<Map<string, ImageBitmap | HTMLImageElement>>(new Map());
  const seenOpenSeqRef = useRef<Map<string, number>>(new Map());
  const userExpandedRef = useRef(false);
  const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const hostListKey = effectiveHostIds.join("\0");
  const primaryAgentKey = agent?.key ?? effectiveAgentKeys[0];
  const floatingDockKey = primaryAgentKey || FLOATING_DOCK_WORKSPACE_KEY;
  const isTuckedToHeader = floatingDockStore.use((s) => Boolean(s.tuckedByAgent[floatingDockKey]));
  const secondaryOffsetPx = floatingDockStore.use((s) => sharedDockOffset(s, floatingDockKey));
  const totalOverlays = floatingDockStore.use((s) => {
    const activeTotal = countTotalActiveFloatingOverlays(s);
    const localLayer = s.layersByAgent[floatingDockKey];
    const localCount = (localLayer?.aiBrowserCount ?? 0) + (localLayer?.portalCount ?? 0);
    return Math.max(activeTotal, localCount, visible ? items.length : 0);
  });

  useEffect(() => {
    if (!visible || items.length === 0) {
      clearFloatingPortalLayer(floatingDockKey);
      return;
    }
    updateFloatingPortalLayer(floatingDockKey, {
      count: items.length,
      paneWidth: parentDims?.w ?? null,
    });
  }, [floatingDockKey, items.length, parentDims?.w, visible]);

  useEffect(() => {
    return () => {
      clearFloatingPortalLayer(floatingDockKey);
    };
  }, [floatingDockKey]);

  const clearHoverTimer = () => {
    if (hoverTimerRef.current !== null) {
      clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
  };

  const scheduleHoverIdx = (nextIdx: number | null) => {
    clearHoverTimer();
    hoverTimerRef.current = setTimeout(() => {
      hoverTimerRef.current = null;
      setHoveredBackIdx(nextIdx);
    }, 65);
  };

  useEffect(() => {
    clearHoverTimer();
    setHoveredBackIdx(null);
  }, [collapsed, items.length, selectedId, stackLayout]);

  useEffect(() => () => clearHoverTimer(), []);

  useEffect(() => {
    userExpandedRef.current = false;
    if (preferredMode === "collapsed") {
      setCollapsed(true);
    } else {
      setCollapsed(false);
      setStackLayout(preferredMode);
    }
  }, [preferredMode]);

  useEffect(() => {
    if (!visible || !hostListKey) return;
    const stops = hostListKey.split("\0").filter(Boolean).map((hid) =>
      subscribeAgentPortalUpdates(hid, primaryAgentKey ?? ""),
    );
    return () => {
      for (const stop of stops) stop();
    };
  }, [hostListKey, primaryAgentKey, visible]);

  useEffect(() => {
    const liveKeys = new Set(items.map((it) => makePortalKey(it.hostId, it.id)));
    for (const prevKey of [...bitmapCacheRef.current.keys()]) {
      if (!liveKeys.has(prevKey)) {
        const cached = bitmapCacheRef.current.get(prevKey);
        bitmapCacheRef.current.delete(prevKey);
        if (cached && "close" in cached && typeof cached.close === "function") cached.close();
      }
    }
    for (const seenKey of [...seenOpenSeqRef.current.keys()]) {
      if (!liveKeys.has(seenKey)) seenOpenSeqRef.current.delete(seenKey);
    }

    let promotedKey: string | null = null;
    let promotedTs = -1;
    const snap = portalStore.get();
    for (const it of items) {
      const itemKey = makePortalKey(it.hostId, it.id);
      const seq = selectPortalOpenSeq(snap, it.hostId, it.id);
      const seenSeq = seenOpenSeqRef.current.get(itemKey) ?? 0;
      if (seq > seenSeq) {
        seenOpenSeqRef.current.set(itemKey, seq);
        const ts = selectPortalOpenedAt(snap, it.hostId, it.id) ?? it.updatedAt;
        if (ts >= promotedTs) {
          promotedTs = ts;
          promotedKey = itemKey;
        }
      } else if (!seenOpenSeqRef.current.has(itemKey)) {
        seenOpenSeqRef.current.set(itemKey, seq);
      }
    }

    if (promotedKey) {
      setSelectedId(promotedKey);
      // Respect "默认收起": stay folded in capsule until user explicitly expands it.
      if (preferredMode !== "collapsed" || userExpandedRef.current) {
        setCollapsed(false);
      }
    } else if (selectedId && !liveKeys.has(selectedId)) {
      const first = items[0];
      setSelectedId(first ? makePortalKey(first.hostId, first.id) : null);
    }
  }, [items, openSeqByKey, openedAtByKey, preferredMode, selectedId]);

  useEffect(() => {
    return () => {
      for (const cached of bitmapCacheRef.current.values()) {
        if ("close" in cached && typeof cached.close === "function") cached.close();
      }
      bitmapCacheRef.current.clear();
    };
  }, []);

  const hasRenderedStage = visible && items.length > 0;
  useEffect(() => {
    if (!hasRenderedStage) return;
    const syncToParent = () => {
      const parent = rootRef.current?.offsetParent as HTMLElement | null;
      const pw = parent?.clientWidth;
      const ph = parent?.clientHeight;
      if (pw && ph) {
        setParentDims((prev) => (prev && prev.w === pw && prev.h === ph ? prev : { w: pw, h: ph }));
      }
      const mainEl = parent?.closest(".v3-main");
      if (parent && mainEl) {
        const pRect = parent.getBoundingClientRect();
        const mRect = mainEl.getBoundingClientRect();
        const onRightEdge = Math.abs(mRect.right - pRect.right) <= AIB_RIGHT_EDGE_OVERLAP_TOLERANCE_PX;
        setSharesMainRightEdge((prev) => (prev === onRightEdge ? prev : onRightEdge));
      }
      setBox((prev) => {
        if (prev.x === null || prev.y === null) return prev;
        const sz = clampPipSize(prev.w, prev.h, pw, ph);
        const pos = clampPipPos(prev.x, prev.y, sz.w, collapsed ? 44 : sz.h, pw, ph);
        return pos.x === prev.x && pos.y === prev.y ? prev : { ...prev, ...pos };
      });
    };
    syncToParent();
    const parent = rootRef.current?.offsetParent as HTMLElement | null;
    const ro = typeof ResizeObserver !== "undefined" && parent ? new ResizeObserver(syncToParent) : null;
    if (ro && parent) ro.observe(parent);
    window.addEventListener("resize", syncToParent);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", syncToParent);
    };
  }, [collapsed, hasRenderedStage]);

  const current = useMemo(
    () => (selectedId ? items.find((i) => makePortalKey(i.hostId, i.id) === selectedId || i.id === selectedId) : undefined) ?? items[0],
    [items, selectedId],
  );
  const currentKey = current ? makePortalKey(current.hostId, current.id) : null;

  const tileCards = useMemo(() => {
    if (items.length <= 4) return items;
    const top = items.slice(0, 4);
    if (current && currentKey && !top.some((i) => makePortalKey(i.hostId, i.id) === currentKey)) {
      return [current, ...top.slice(0, 3)];
    }
    return top;
  }, [current, currentKey, items]);

  const cascadeCards = useMemo(() => {
    if (items.length <= 1) return items;
    const top = items.slice(0, 3);
    if (current && currentKey && !top.some((i) => makePortalKey(i.hostId, i.id) === currentKey)) {
      return [current, ...top.slice(0, 2)];
    }
    return top;
  }, [current, currentKey, items]);

  const tabs = shellStore.use((s) => s.tabs);
  const dockedPortalTab = useMemo(() => {
    const key = agent?.key ?? effectiveAgentKeys[0];
    if (!key) return null;
    return tabs.find((t) => tabLeaves(t).some((l) => l.content.kind === "portal" && l.content.agentKey === key)) ?? null;
  }, [agent?.key, effectiveAgentKeys, tabs]);

  const dockHostId = agent?.deviceId ?? current?.hostId ?? "";
  const dockAgentKey = agent?.key ?? current?.agentKey ?? effectiveAgentKeys[0] ?? "";
  const setFolded = useCallback(
    (nextCollapsed: boolean) => {
      clearHoverTimer();
      setHoveredBackIdx(null);
      userExpandedRef.current = !nextCollapsed;
      setCollapsed(nextCollapsed);
    },
    [clearHoverTimer],
  );

  const pendingSessionFlipRef = useRef<{ rect: PipRectLike; durationMs: number; easing: string } | null>(null);
  const handleAnimatedFold = useCallback(
    (nextCollapsed: boolean) => {
      const el = rootRef.current;
      if (el && gesture === "idle") {
        const r = el.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) {
          pendingSessionFlipRef.current = {
            rect: { left: r.left, top: r.top, width: r.width, height: r.height },
            durationMs: nextCollapsed ? PIP_COLLAPSE_DURATION_MS : PIP_EXPAND_DURATION_MS,
            easing: nextCollapsed ? PIP_COLLAPSE_EASING : PIP_EXPAND_EASING,
          };
        }
      }
      setFolded(nextCollapsed);
    },
    [gesture, setFolded],
  );
  const handleAnimatedToggleCollapse = useCallback(() => {
    handleAnimatedFold(!collapsed);
  }, [collapsed, handleAnimatedFold]);

  useIsomorphicLayoutEffect(() => {
    const pending = pendingSessionFlipRef.current;
    if (!pending) return;
    pendingSessionFlipRef.current = null;
    const origin = box.x === null || box.y === null ? "top right" : "top left";
    return animatePipFlip(rootRef.current, pending.rect, {
      durationMs: pending.durationMs,
      easing: pending.easing,
      origin,
      onSettled: () => {
        if (typeof window !== "undefined") {
          window.dispatchEvent(new CustomEvent(PORTAL_STAGE_RECHECK_EVENT));
        }
      },
    });
  }, [box.x, box.y, collapsed]);

  useEffect(() => {
    return () => cancelActivePipMotion(rootRef.current);
  }, []);

  const handleDockToTab = useCallback(() => {
    if (!current) return;
    if (!dockAgentKey) {
      onExpandPortal(current.id, current.hostId);
      return;
    }
    const label = agent?.title || agent?.name || formatPortalDisplayTitle(current);
    openPortalTab(dockHostId, dockAgentKey, `${label} · 浮窗 (${items.length})`, {
      activePortalId: current.id,
      spaceKey: shellStore.get().selectedSpace,
    });
    clearHoverTimer();
    setHoveredBackIdx(null);
    userExpandedRef.current = false;
    setCollapsed(true);
  }, [agent?.name, agent?.title, clearHoverTimer, current, dockAgentKey, dockHostId, items.length, onExpandPortal]);

  if (!visible || !items.length || !current || isTuckedToHeader) return null;

  const isMulti = items.length > 1;
  const isTile = !collapsed && stackLayout === "tile";
  const isCascade = isMulti && !collapsed && stackLayout === "cascade";
  const backItems =
    !isTile && !isCascade && isMulti && !collapsed
      ? items.filter((i) => makePortalKey(i.hostId, i.id) !== currentKey).slice(0, 3)
      : [];
  const cardIndexOf = (it: PortalItem) => {
    const targetKey = makePortalKey(it.hostId, it.id);
    return items.findIndex((i) => makePortalKey(i.hostId, i.id) === targetKey) + 1;
  };

  const setExpandedLayout = (next: "fan" | "tile" | "cascade") => {
    clearHoverTimer();
    setHoveredBackIdx(null);
    userExpandedRef.current = true;
    setStackLayout(next);
    setCollapsed(false);
  };

  const currentAnchorRect = () => {
    const el = rootRef.current;
    const parent = el?.offsetParent as HTMLElement | null;
    if (el && parent) {
      const r = el.getBoundingClientRect();
      const pr = parent.getBoundingClientRect();
      const sz = clampPipSize(box.w, box.h, parent.clientWidth, parent.clientHeight);
      return {
        x: box.x ?? Math.round(r.left - pr.left),
        y: box.y ?? Math.round(r.top - pr.top),
        w: sz.w,
        h: sz.h,
        parentW: parent.clientWidth,
        parentH: parent.clientHeight,
      };
    }
    return {
      x: box.x ?? Math.max(PIP_MARGIN, (typeof window !== "undefined" ? window.innerWidth : 1000) - box.w - 16),
      y: box.y ?? PIP_MARGIN,
      w: box.w,
      h: box.h,
      parentW: typeof window !== "undefined" ? window.innerWidth : 1200,
      parentH: typeof window !== "undefined" ? window.innerHeight : 800,
    };
  };

  const startMoveDrag = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest("button")) return;
    e.preventDefault();
    const startX = e.clientX;
    const startY = e.clientY;
    const orig = currentAnchorRect();
    let moved = false;
    setGesture("drag");
    e.currentTarget.setPointerCapture(e.pointerId);

    const onMove = (ev: PointerEvent) => {
      const dx = ev.clientX - startX;
      const dy = ev.clientY - startY;
      if (!moved && Math.hypot(dx, dy) < 4) return;
      moved = true;
      const h = collapsed ? 44 : orig.h;
      const maxX = Math.max(PIP_MARGIN, orig.parentW - orig.w - PIP_MARGIN);
      const maxY = Math.max(PIP_MARGIN, orig.parentH - h - PIP_MARGIN);
      setBox((prev) => ({
        ...prev,
        x: Math.round(Math.max(PIP_MARGIN, Math.min(maxX, orig.x + dx))),
        y: Math.round(Math.max(PIP_MARGIN, Math.min(maxY, orig.y + dy))),
      }));
    };
    const finish = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", finish);
      setGesture("idle");
      if (!moved) {
        if (collapsed) {
          setFolded(false);
        } else {
          onExpandPortal(current.id, current.hostId);
        }
      }
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", finish);
  };

  const startResize = (dir: ResizeDir) => (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || collapsed || isCascade || isTile) return;
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const startY = e.clientY;
    const orig = currentAnchorRect();
    const origRight = orig.x + orig.w;
    const origBottom = orig.y + orig.h;
    setGesture("resize");
    e.currentTarget.setPointerCapture(e.pointerId);

    const onMove = (ev: PointerEvent) => {
      const dx = ev.clientX - startX;
      const dy = ev.clientY - startY;
      let nextX = orig.x;
      let nextY = orig.y;
      let nextW = orig.w;
      let nextH = orig.h;

      if (dir.includes("e")) nextW = orig.w + dx;
      if (dir.includes("s")) nextH = orig.h + dy;
      if (dir.includes("w")) {
        nextW = orig.w - dx;
        nextX = origRight - Math.max(PIP_MIN_W, Math.min(PIP_MAX_W, nextW));
      }
      if (dir.includes("n")) {
        nextH = orig.h - dy;
        nextY = origBottom - Math.max(PIP_MIN_H, Math.min(PIP_MAX_H, nextH));
      }
      const clampedSz = clampPipSize(nextW, nextH, orig.parentW, orig.parentH);
      if (dir.includes("w")) nextX = origRight - clampedSz.w;
      if (dir.includes("n")) nextY = origBottom - clampedSz.h;
      const maxX = Math.max(PIP_MARGIN, orig.parentW - clampedSz.w - PIP_MARGIN);
      const maxY = Math.max(PIP_MARGIN, orig.parentH - clampedSz.h - PIP_MARGIN);
      setBox({
        w: clampedSz.w,
        h: clampedSz.h,
        x: Math.round(Math.max(PIP_MARGIN, Math.min(maxX, nextX))),
        y: Math.round(Math.max(PIP_MARGIN, Math.min(maxY, nextY))),
      });
    };
    const finish = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", finish);
      setGesture("idle");
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", finish);
  };

  const effectiveSz = parentDims ? clampPipSize(box.w, box.h, parentDims.w, parentDims.h) : { w: box.w, h: box.h };
  const fanPadY = backItems.length * PIP_FAN_STEP_Y;
  const fanPadX = backItems.length * PIP_FAN_STEP_X;
  const fanPeekExpandY = Math.min(128, Math.max(84, Math.round(effectiveSz.h * 0.56)));
  const isNarrowPane = Boolean(parentDims && parentDims.w < 430);
  const isCompactPane = Boolean(parentDims && parentDims.w < 260);
  const compactCls = isCompactPane ? " is-compact-pane" : "";
  const handleTuckToHeader = () => setAgentFloatingTucked(floatingDockKey, true);
  const handleTuckAll = () => tuckAll();
  const effectiveSecondaryOffsetPx = sharesMainRightEdge ? secondaryOffsetPx : 0;
  const applyAibClear = effectiveSecondaryOffsetPx > 0 && (isTile || isCascade || (box.x === null && box.y === null));
  const aibClearCls = applyAibClear ? " has-aib-clear" : "";
  const aibClearStyle = applyAibClear
    ? ({ ["--aib-pip-clear-y" as string]: `${effectiveSecondaryOffsetPx}px` } as React.CSSProperties)
    : undefined;

  // Only an existing tab has a different destination. All inline previews share one capsule.
  if (dockedPortalTab) {
    const label = items.length > 1 ? `${items.length} 个预览窗口` : formatPortalDisplayTitle(current);
    const overflowClearStyle =
      effectiveSecondaryOffsetPx > 0
        ? ({ ["--aib-pip-clear-y" as string]: `${effectiveSecondaryOffsetPx}px` } as React.CSSProperties)
        : undefined;
    return (
      <div
        ref={rootRef}
        className={`session-portal-pip is-collapsed is-overflow-dock${mode === "term" ? " in-term" : ""}${compactCls}${effectiveSecondaryOffsetPx > 0 ? " has-aib-clear" : ""}`}
        style={overflowClearStyle}
        role="region"
        aria-label={`浮窗已收纳 · ${label}`}
      >
        <div className="session-portal-pip-card-shell is-collapsed">
          <div className="session-portal-pip-head">
            <span className="session-portal-pip-ic">{portalIcon(current)}</span>
            <PocketTooltip label={formatPortalTooltipTitle(current)}>
              <span className="session-portal-pip-title truncate" tabIndex={0}>{label}</span>
            </PocketTooltip>
            <PocketHintButton
              type="button"
              className="session-portal-pip-count-badge"
              tooltip="在标签页查看全部预览"
              onClick={handleDockToTab}
            >
              切至标签
            </PocketHintButton>
            {totalOverlays > 1 ? (
              <PocketHintButton
                type="button"
                className="session-portal-pip-count-badge"
                tooltip="全部收进顶栏"
                aria-label="全部收起"
                onClick={handleTuckAll}
              >
                全部收起
              </PocketHintButton>
            ) : null}
            <PocketHintButton
              type="button"
              className="session-portal-pip-btn"
              tooltip="收进顶栏"
              aria-label="收入顶栏（不遮挡）"
              data-testid="session-portal-tuck-btn"
              onClick={handleTuckToHeader}
            >
              <Minimize2 size={12} />
            </PocketHintButton>
          </div>
        </div>
      </div>
    );
  }

  const sizeClamp: React.CSSProperties = { maxWidth: "calc(100% - 20px)", maxHeight: "calc(100% - 20px)" };
  const collapsedClamp: React.CSSProperties = {
    maxWidth: isCompactPane ? "calc(100% - 16px)" : "min(256px, calc(100% - 20px))",
  };
  const outerExtraH = (!collapsed && isMulti ? 40 : 0) + fanPadY;
  const posStyle: React.CSSProperties =
    isCascade || isTile
      ? { ...sizeClamp, ...aibClearStyle }
      : box.x !== null && box.y !== null
        ? {
            left: box.x,
            top: box.y,
            right: "auto",
            bottom: "auto",
            ...(collapsed ? collapsedClamp : { ...sizeClamp, width: effectiveSz.w + fanPadX, height: effectiveSz.h + outerExtraH }),
          }
        : collapsed
          ? { ...collapsedClamp, ...aibClearStyle }
          : { width: effectiveSz.w + fanPadX, height: effectiveSz.h + outerExtraH, ...sizeClamp, ...aibClearStyle };

  const dirs: ResizeDir[] = ["n", "s", "e", "w", "nw", "ne", "sw", "se"];

  const renderModeButtons = (activeMode: "fan" | "tile" | "cascade") => (
    <div className="session-portal-mode-acts" role="group" aria-label="多窗口排列方式">
      <PocketHintButton
        type="button"
        className={`session-portal-stack-toggle${activeMode === "fan" ? " is-active" : ""}`}
        tooltip="叠放窗口，悬停查看"
        aria-label="叠牌露头"
        aria-pressed={activeMode === "fan"}
        onClick={() => setExpandedLayout("fan")}
      >
        <Layers size={11} />
        <span>叠牌</span>
      </PocketHintButton>
      <PocketHintButton
        type="button"
        className={`session-portal-stack-toggle${activeMode === "tile" ? " is-active" : ""}`}
        tooltip="平铺查看所有窗口"
        aria-label="平铺展开"
        aria-pressed={activeMode === "tile"}
        onClick={() => setExpandedLayout("tile")}
      >
        <LayoutGrid size={11} />
        <span>平铺</span>
      </PocketHintButton>
      <PocketHintButton
        type="button"
        className={`session-portal-stack-toggle${activeMode === "cascade" ? " is-active" : ""}`}
        tooltip="纵向排列窗口"
        aria-label="纵向叠列"
        aria-pressed={activeMode === "cascade"}
        onClick={() => setExpandedLayout("cascade")}
      >
        <Rows3 size={11} />
        <span>叠列</span>
      </PocketHintButton>
    </div>
  );

  const renderStackActions = (mode: "fan" | "tile" | "cascade", showModes = true) => (
    <div className="session-portal-cascade-acts">
      {showModes ? renderModeButtons(mode) : null}
      {totalOverlays > 1 ? (
        <PocketHintButton
          type="button"
          className="session-portal-pip-count-badge"
          tooltip="全部收进顶栏"
          aria-label="全部收起"
          onClick={handleTuckAll}
        >
          全部收起
        </PocketHintButton>
      ) : null}
      <PocketHintButton
        type="button"
        className="session-portal-pip-btn"
        tooltip="收进顶栏"
        aria-label="收入顶栏（不遮挡）"
        onClick={handleTuckToHeader}
      >
        <Minimize2 size={12} />
      </PocketHintButton>
      <PocketHintButton
        type="button"
        className="session-portal-pip-btn"
        tooltip="在原处折叠"
        aria-label="收起成胶囊"
        onClick={() => handleAnimatedFold(true)}
      >
        <ChevronUp size={13} />
      </PocketHintButton>
    </div>
  );

  const renderStackBar = (activeMode: "fan" | "tile" | "cascade", showModeControls = true) => {
    if (activeMode === "fan" && items.length <= 4) {
      return (
        <div className="session-portal-stack-bar is-compact" role="region" aria-label="多窗口叠牌控制">
          <span className="session-portal-cascade-label" aria-label={`${items.length} 个窗口`}>
            <Layers size={12} />
            <span>{items.length}</span>
          </span>
          {renderStackActions("fan", showModeControls)}
        </div>
      );
    }

    return (
      <div className="session-portal-stack-bar" role="tablist" aria-label="多窗口切换">
        <div className="session-portal-stack-pills">
          {items.map((it, idx) => {
            const itemKey = makePortalKey(it.hostId, it.id);
            const active = itemKey === currentKey;
            return (
              <div key={itemKey} className={`session-portal-stack-pill${active ? " is-active" : ""}`}>
                <PocketHintButton
                  type="button"
                  role="tab"
                  aria-selected={active}
                  className="session-portal-stack-pill-btn"
                  tooltip={formatPortalTooltipTitle(it)}
                  onClick={() => {
                    setSelectedId(itemKey);
                    setHoveredBackIdx(null);
                    setFolded(false);
                  }}
                >
                  <span className="session-portal-card-num is-mini">{idx + 1}</span>
                  <span className="session-portal-stack-pill-ic">{portalIcon(it)}</span>
                  <span className="truncate">{formatPortalDisplayTitle(it)}</span>
                </PocketHintButton>
                <PocketHintButton
                  type="button"
                  className="session-portal-stack-pill-close"
                  aria-label={`关闭 ${formatPortalDisplayTitle(it)}`}
                  tooltip="关闭预览"
                  onClick={(e) => {
                    e.stopPropagation();
                    void closePortalSurface(it.hostId, it.id);
                  }}
                >
                  <X size={10} />
                </PocketHintButton>
              </div>
            );
          })}
        </div>
        {showModeControls ? renderModeButtons(activeMode) : null}
      </div>
    );
  };

  if (isTile) {
    return (
      <div
        ref={rootRef}
        className={`session-portal-pip is-tile${mode === "term" ? " in-term" : ""}${compactCls}${aibClearCls}`}
        style={posStyle}
        role="region"
        aria-label={`跨端多窗口平铺 · 共 ${items.length} 个`}
        onMouseDown={(e) => {
          if (!(e.target as HTMLElement).closest(".session-portal-pip-preview")) {
            e.preventDefault();
          }
        }}
      >
        <div className="session-portal-cascade-bar">
          <span className="session-portal-cascade-label" aria-label={`${items.length} 个窗口`}>
            <LayoutGrid size={12} />
            <span>{items.length}</span>
          </span>
          {renderStackActions("tile", isMulti)}
        </div>
        {items.length > 4 ? renderStackBar("tile", false) : null}
        <div className={`session-portal-tile-grid${tileCards.length === 1 ? " is-single" : ""}${isNarrowPane ? " is-narrow" : ""}`}>
          {tileCards.map((it) => {
            const itemKey = makePortalKey(it.hostId, it.id);
            const active = itemKey === currentKey;
            return (
              <div key={itemKey} className={`session-portal-tile-item${active ? " is-active" : ""}`}>
                <PortalMiniCard
                  item={it}
                  contextAgent={agent}
                  visible={visible}
                  isActive={active}
                  cardNumber={cardIndexOf(it)}
                  fps={active ? 30 : 15}
                  maxWidth={720}
                  quality={50}
                  bitmapCacheRef={bitmapCacheRef}
                  onFocusCard={() => setSelectedId(itemKey)}
                  onExpandPortal={onExpandPortal}
                  onClosePortal={(pid, hid) => void closePortalSurface(hid, pid)}
                />
              </div>
            );
          })}
        </div>
      </div>
    );
  }

  if (isCascade) {
    return (
      <div
        ref={rootRef}
        className={`session-portal-pip is-cascade${mode === "term" ? " in-term" : ""}${compactCls}${aibClearCls}`}
        style={posStyle}
        role="region"
        aria-label={`跨端多窗口叠列 · 共 ${items.length} 个`}
        onMouseDown={(e) => {
          if (!(e.target as HTMLElement).closest(".session-portal-pip-preview")) {
            e.preventDefault();
          }
        }}
      >
        <div className="session-portal-cascade-bar">
          <span className="session-portal-cascade-label" aria-label={`${items.length} 个窗口`}>
            <Rows3 size={12} />
            <span>{items.length}</span>
          </span>
          {renderStackActions("cascade", true)}
        </div>
        {items.length > 3 ? renderStackBar("cascade", false) : null}
        <div className="session-portal-cascade">
          {cascadeCards.map((it) => {
            const itemKey = makePortalKey(it.hostId, it.id);
            const active = itemKey === currentKey;
            return (
              <div key={itemKey} className={`session-portal-cascade-item${active ? " is-active" : ""}`}>
                <PortalMiniCard
                  item={it}
                  contextAgent={agent}
                  visible={visible}
                  isActive={active}
                  cardNumber={cardIndexOf(it)}
                  fps={active ? 30 : 15}
                  maxWidth={800}
                  quality={54}
                  bitmapCacheRef={bitmapCacheRef}
                  onFocusCard={() => setSelectedId(itemKey)}
                  onExpandPortal={onExpandPortal}
                  onClosePortal={(pid, hid) => void closePortalSurface(hid, pid)}
                />
              </div>
            );
          })}
        </div>
      </div>
    );
  }

  return (
    <div
      ref={rootRef}
      className={`session-portal-pip${mode === "term" ? " in-term" : ""}${collapsed ? " is-collapsed" : ""}${isMulti ? " has-multi" : ""}${compactCls}${aibClearCls}${gesture === "drag" ? " is-dragging" : ""}${gesture === "resize" ? " is-resizing" : ""}`}
      data-gesturing={gesture !== "idle" ? gesture : undefined}
      style={posStyle}
      role="region"
      aria-label={`跨端回传浮窗 · ${current.title}`}
      onMouseDown={(e) => {
        if (!(e.target as HTMLElement).closest(".session-portal-pip-preview")) {
          e.preventDefault();
        }
      }}
    >
      {!collapsed && isMulti ? renderStackBar("fan", true) : null}

      <div
        className={`session-portal-deck-stage${backItems.length > 0 ? " has-back" : ""}`}
        style={backItems.length > 0 ? { paddingTop: fanPadY, paddingLeft: fanPadX } : undefined}
        onMouseLeave={() => {
          clearHoverTimer();
          setHoveredBackIdx(null);
        }}
      >
        {backItems.map((backIt, idx) => {
          const backKey = makePortalKey(backIt.hostId, backIt.id);
          const z = idx + 1;
          const cardNum = cardIndexOf(backIt);
          const isHovered = hoveredBackIdx === idx;
          const isPartedDown = hoveredBackIdx !== null && idx > hoveredBackIdx;
          const depth = backItems.length - idx;
          const shiftY = isPartedDown ? fanPeekExpandY : isHovered ? -2 : 0;
          return (
            <div
              key={backKey}
              className={`session-portal-deck-back${isHovered ? " is-hovered" : ""}${isPartedDown ? " is-parted" : ""}`}
              data-depth={String(depth)}
              style={{
                top: idx * PIP_FAN_STEP_Y,
                left: idx * PIP_FAN_STEP_X,
                width: `calc(100% - ${fanPadX}px)`,
                height: `calc(100% - ${fanPadY}px)`,
                zIndex: z,
                transform: `translate3d(0, ${shiftY}px, 0)`,
              }}
              onMouseEnter={() => scheduleHoverIdx(idx)}
            >
              <PortalMiniCard
                item={backIt}
                contextAgent={agent}
                visible={visible}
                isActive={false}
                inDeckBack
                cardNumber={cardNum}
                fps={isHovered ? 24 : 0}
                maxWidth={720}
                quality={52}
                bitmapCacheRef={bitmapCacheRef}
                onFocusCard={() => {
                  clearHoverTimer();
                  setSelectedId(backKey);
                  setHoveredBackIdx(null);
                  setFolded(false);
                }}
                onExpandPortal={onExpandPortal}
                onClosePortal={(pid, hid) => void closePortalSurface(hid, pid)}
              />
            </div>
          );
        })}

        <div
          className={`session-portal-deck-front${hoveredBackIdx !== null && backItems.length > 0 ? " is-parted" : ""}`}
          style={{
            ...(backItems.length > 0 ? { zIndex: backItems.length + 2 } : {}),
            ...(backItems.length > 0
              ? {
                  transform:
                    hoveredBackIdx !== null ? `translate3d(0, ${fanPeekExpandY}px, 0)` : "translate3d(0, 0, 0)",
                }
              : {}),
          }}
          onMouseEnter={() => {
            if (hoveredBackIdx !== null) scheduleHoverIdx(null);
          }}
        >
          {!collapsed
            ? dirs.map((d) => (
                <div
                  key={d}
                  className={`pip-resize-handle pip-resize-${d}`}
                  onPointerDown={startResize(d)}
                  aria-hidden
                />
              ))
            : null}
          <PortalMiniCard
            key={currentKey ?? current.id}
            item={current}
            contextAgent={agent}
            visible={visible}
            collapsed={collapsed}
            isActive
            cardNumber={cardIndexOf(current)}
            stackCount={items.length}
            fps={60}
            maxWidth={960}
            quality={62}
            bitmapCacheRef={bitmapCacheRef}
            onStartHeaderDrag={startMoveDrag}
            onToggleCollapse={handleAnimatedToggleCollapse}
            onTuckToHeader={handleTuckToHeader}
            onTuckAll={totalOverlays > 1 && !isMulti ? handleTuckAll : undefined}
            onDockToTab={dockAgentKey ? handleDockToTab : undefined}
            onExpandPortal={onExpandPortal}
            onClosePortal={(pid, hid) => void closePortalSurface(hid, pid)}
          />
        </div>
      </div>
    </div>
  );
}
