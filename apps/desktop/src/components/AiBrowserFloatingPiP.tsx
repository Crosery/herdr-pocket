import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, ChevronDown, ChevronUp, ExternalLink, Globe, Hand, Minimize2, Monitor, OctagonX, Play, Smartphone, X } from "lucide-react";
import type { BrowserSpaceOwnership, PortalFramePayload, PortalItem } from "@herdr-pocket/protocol";
import {
  RESIZE_HYSTERESIS_PX,
  createFrameDimensionGuard,
  shouldCommitResizedMeasurement,
} from "../lib/browserPreviewGuard";
import {
  PIP_DEFAULT,
  PIP_PORTRAIT,
  clampFloatingPipBox,
  createPipPreview,
  resizeFloatingPipBox,
  type FloatingPipBox,
  type PipResizeEdge,
  formatComputerUseModeLabel,
  getFloatingPipAiActionAt,
  getNativeBrowserSurfaceCount,
  isPortraitComputerUseFrame,
  makeFloatingPipItemKey,
  orderFloatingPipSpacePills,
  resolveAutoFocusFloatingPipItem,
  selectFloatingAiBrowserItems,
  subscribeNativeBrowserSurface,
} from "../lib/aiBrowserPip";
import { browserSpacesStore } from "../lib/browserSpaces";
import {
  readPortalAiBrowserPages,
  type BrowserTabBadgeInput,
  type BrowserTabBadgeItem,
} from "../lib/browserTabBadges";
import { logPipEvent } from "../lib/browserDiagTelemetry";
import {
  FLOATING_DOCK_WORKSPACE_KEY,
  clearFloatingAiBrowserLayer,
  countTotalActiveFloatingOverlays,
  floatingDockStore,
  isSpaceFloatingTucked,
  makeFloatingDockSpaceKey,
  setAgentFloatingTucked,
  setSpaceFloatingTucked,
  tuckAll,
  updateFloatingAiBrowserLayer,
} from "../lib/floatingDock";
import { useLocalHostDeviceId } from "../lib/fonts";
import { previewFps } from "../lib/previewFrames";
import { startPipStreamWithFastFirstFrame } from "../lib/pipFastStart";
import { native } from "../lib/native";
import {
  capturePortalFrameOnce,
  closePortalSurface,
  formatPortalDisplayTitle,
  formatPortalTooltipTitle,
  makePortalKey,
  portalStore,
  selectPortalFrame,
  selectPortalItem,
  selectPortalOpenSeq,
  sendPortalInput,
  subscribePortalFrames,
} from "../lib/portalClient";
import { createConfigOnlyPortalInputSender, resolvePipSecondaryMetaText } from "../lib/portalStageResilience";
import type { ContainedFrameRect } from "../lib/portalStageCoords";
import { rpcCall } from "../lib/relay";
import { liveStore } from "../lib/store";
import { openAiBrowserTab, openPortalTab, shellStore, tabLeaves } from "../shell/shellStore";
import {
  AiBrowserCursorOverlay,
  isAiCursorOverlayVisible,
} from "./AiBrowserCursorOverlay";
import { AiBrowserCursorTrailLayer, CURSOR_TRAIL_EPHEMERAL_HOLD_MS } from "./AiBrowserCursorTrailLayer";
import {
  animatePipFlip,
  animatePipRestoreEnter,
  animatePipTuckExit,
  cancelActivePipMotion,
  PIP_COLLAPSE_DURATION_MS,
  PIP_COLLAPSE_EASING,
  PIP_EXPAND_DURATION_MS,
  PIP_EXPAND_EASING,
  PIP_SNAP_DOCK_DURATION_MS,
  type PipRectLike,
} from "../lib/pipMotion";
import { browserHubCacheStore } from "./BrowserSpacesHub";
import { BrowserTabIndexStrip } from "./BrowserTabIndexStrip";
import { modalStackStore, overlayStore, PocketHintButton, PocketTooltip, useToast } from "./PocketUI";
import { PORTAL_STAGE_RECHECK_EVENT, PortalRemoteStage } from "./PortalRemoteStage";
import "../styles/ai-browser-pip.css";

const DRAG_THRESHOLD_PX = 3;
const PIP_STREAM_MAX_WIDTH = 960;
const PIP_STREAM_QUALITY = 72;
const PIP_PROPORTIONAL_ASPECT_TOLERANCE = 0.03;
const ZERO_PAN = { x: 0, y: 0 };
const EMPTY_MODS: string[] = [];
const NOOP = () => {};

interface PipBox {
  x: number | null;
  y: number | null;
  w: number;
  h: number;
  resized?: boolean;
}

const INITIAL_BOX: PipBox = { x: null, y: null, ...PIP_DEFAULT };

function readPipLayout(el: HTMLElement, parent: HTMLElement, box: PipBox) {
  // Both hosts are unpadded positioning contexts. DOMRects include the stage entrance scale.
  const host = getComputedStyle(parent);
  const width = Math.floor(parseFloat(host.width) || parent.clientWidth);
  const height = Math.floor(parseFloat(host.height) || parent.clientHeight);
  const style = getComputedStyle(el);
  const rect = clampFloatingPipBox({
    x: box.x,
    y: box.y,
    w: parseFloat(style.width),
    h: parseFloat(style.height),
  }, width, height, { measured: true, anchorTop: el.offsetTop });
  return { width, height, rect };
}

interface SuppressedScopeEntry {
  id: string;
  hostId?: string;
  spaceId: string;
  itemAgentKey?: string;
}

function formatHostLabel(url?: string): string {
  if (!url) return "";
  try {
    const parsed = new URL(url);
    return parsed.host || url;
  } catch {
    return url;
  }
}

const useIsomorphicLayoutEffect = typeof document !== "undefined" ? useLayoutEffect : useEffect;
const floatingAibPipOwners = new WeakMap<Element, Set<symbol>>();

function acquireFloatingAibPipClass(mainEl: Element | null, token: symbol): void {
  if (!mainEl) return;
  let owners = floatingAibPipOwners.get(mainEl);
  if (!owners) {
    owners = new Set<symbol>();
    floatingAibPipOwners.set(mainEl, owners);
  }
  owners.add(token);
  mainEl.classList.add("has-floating-aib-pip");
}

function releaseFloatingAibPipClass(mainEl: Element | null, token: symbol): void {
  if (!mainEl) return;
  const owners = floatingAibPipOwners.get(mainEl);
  if (!owners) {
    mainEl.classList.remove("has-floating-aib-pip");
    return;
  }
  owners.delete(token);
  if (owners.size === 0) {
    floatingAibPipOwners.delete(mainEl);
    mainEl.classList.remove("has-floating-aib-pip");
  }
}

/**
 * Synchronous pre-mount gate for floating PiP rendering and `pip.show` telemetry.
 * Prevents 21-23ms ghost flashes where PiP briefly mounts before `PocketModal` / drawer /
 * overlay occlusion hides it on the next effect cycle.
 */
export function shouldRenderFloatingPip(params: {
  hasActiveItem: boolean;
  modalOpen: boolean;
  overlaysOpen: number;
  modalStackCount: number;
  drawerOpen: boolean;
  isTucked: boolean;
  suspendedByInline: boolean;
  occludedByNative: boolean;
}): boolean {
  return Boolean(
    params.hasActiveItem &&
      !params.modalOpen &&
      params.overlaysOpen <= 0 &&
      params.modalStackCount <= 0 &&
      !params.drawerOpen &&
      !params.isTucked &&
      !params.suspendedByInline &&
      !params.occludedByNative,
  );
}

/** Frame traffic and cursor expiry should only invalidate the preview, not the whole window. */
function PipPreviewStage({ item, hidden, streamFps }: { item: PortalItem; hidden: boolean; streamFps: number }) {
  const rawFrame = portalStore.use((s) => selectPortalFrame(s, item.hostId, item.id));
  const frameGuardRef = useRef<ReturnType<typeof createFrameDimensionGuard> | null>(null);
  const itemCompositeKey = makePortalKey(item.hostId, item.id);
  const guardPortalIdRef = useRef<string>(itemCompositeKey);
  const stableFrameRef = useRef<PortalFramePayload | undefined>(undefined);
  if (!frameGuardRef.current || guardPortalIdRef.current !== itemCompositeKey) {
    frameGuardRef.current = createFrameDimensionGuard();
    guardPortalIdRef.current = itemCompositeKey;
    stableFrameRef.current = undefined;
  }

  let frame = stableFrameRef.current;
  if (rawFrame) {
    const incomingW = rawFrame.logicalWidth && rawFrame.logicalWidth > 0 ? rawFrame.logicalWidth : rawFrame.width;
    const incomingH = rawFrame.logicalHeight && rawFrame.logicalHeight > 0 ? rawFrame.logicalHeight : rawFrame.height;
    const committed = frameGuardRef.current.getCommitted();
    const isProportionalScale =
      committed !== null &&
      incomingW > 0 &&
      incomingH > 0 &&
      committed.width > 0 &&
      committed.height > 0 &&
      Math.abs(incomingW / incomingH - committed.width / committed.height) /
        Math.max(incomingW / incomingH, committed.width / committed.height) <=
        PIP_PROPORTIONAL_ASPECT_TOLERANCE;
    if (isProportionalScale) {
      stableFrameRef.current = rawFrame;
      frame = rawFrame;
    } else {
      const decision = frameGuardRef.current.evaluate({ width: incomingW, height: incomingH });
      if (decision.accept || !stableFrameRef.current) {
        stableFrameRef.current = rawFrame;
        frame = rawFrame;
      }
    }
  } else {
    frame = undefined;
  }

  const committedDims = frameGuardRef.current.getCommitted();
  const guardedItem = useMemo<PortalItem>(() => {
    if (!committedDims) return item;
    if (item.width === committedDims.width && item.height === committedDims.height) return item;
    return {
      ...item,
      width: committedDims.width,
      height: committedDims.height,
    };
  }, [committedDims?.height, committedDims?.width, item]);

  const cu = guardedItem.computerUse;
  const cursor = cu ? cu.cursor : guardedItem.aiBrowserCursor;
  const rawOwnership = cu ? cu.ownership : guardedItem.aiBrowserOwnership;
  const ownership: BrowserSpaceOwnership | undefined = rawOwnership === "stoppedByPerson" ? "user" : rawOwnership;
  const showCursor = isAiCursorOverlayVisible({ cursor, ownership, hidden, persistWhileWorking: true });

  const renderCursor = useCallback((stageRect: ContainedFrameRect) => (
    <>
      <AiBrowserCursorTrailLayer
        cursor={cursor}
        ownership={ownership}
        stageRect={stageRect}
        surface="pip"
        spaceId={guardedItem.aiBrowserSpaceId ?? cu?.sessionId}
        portalId={guardedItem.id}
        pageKey={guardedItem.aiBrowserPageLabel}
        pageUrl={guardedItem.url}
        hidden={hidden}
        persistWhileWorking={false}
        trailHoldMs={CURSOR_TRAIL_EPHEMERAL_HOLD_MS}
      />
      <AiBrowserCursorOverlay
        cursor={cursor}
        ownership={ownership}
        stageRect={stageRect}
        surface="pip"
        spaceId={guardedItem.aiBrowserSpaceId ?? cu?.sessionId}
        portalId={guardedItem.id}
        pageKey={guardedItem.aiBrowserPageLabel}
        hidden={hidden}
        persistWhileWorking
      />
    </>
  ), [cu?.sessionId, cursor, guardedItem.aiBrowserPageLabel, guardedItem.aiBrowserSpaceId, guardedItem.id, guardedItem.url, hidden, ownership]);

  const handlePipControlInput = useMemo(
    () => createConfigOnlyPortalInputSender({ hostId: item.hostId, portalId: item.id, send: sendPortalInput, captureFallback: () => capturePortalFrameOnce(item.hostId, item.id, { maxWidth: PIP_STREAM_MAX_WIDTH, quality: PIP_STREAM_QUALITY }) }),
    [item.hostId, item.id],
  );
  const Icon = !cu ? Globe : cu.platform === "android" ? Smartphone : Monitor;
  return (
    <PortalRemoteStage
      item={guardedItem}
      frame={frame}
      controlMode="view"
      showRemoteCursor={false}
      hasExternalGhostPointer={showCursor}
      agentCursorActive={showCursor}
      zoom={1}
      pan={ZERO_PAN}
      onPanChange={NOOP}
      onZoomChange={NOOP}
      latchedMods={EMPTY_MODS}
      onConsumeLatchedMods={NOOP}
      onSendInput={handlePipControlInput}
      renderStageOverlay={renderCursor}
      targetFps={streamFps}
      placeholder={(
        <div className="aib-pip-placeholder">
          <Icon size={18} />
          <span>{item.streamError || (cu ? cu.statusText || "正在连接桌面操作实时画面…" : item.aiBrowserStatusText || "正在连接 AI 浏览器实时画面…")}</span>
        </div>
      )}
    />
  );
}

/**
 * Workspace-level Floating / Docked AI Browser mini-window mounted inside
 * `.v3-main` or the dedicated Assistant stage. Strictly scopes attributed
 * `agentWorking` spaces to the active agent instance, renders the unified
 * `<AiBrowserCursorOverlay surface="pip" />` inside `<PortalRemoteStage>`
 * strictly WITHOUT `onViewportChange`, and yields cleanly to OS-native browser
 * surfaces without touching `overlayStore`.
 */
export interface AssistantInlineBrowserContextValue {
  /** Opens a floating portal inline inside the Assistant page instead of switching to Workbench. */
  openInline: (item: PortalItem, opts?: { takeover?: boolean }) => void;
  /** True while an inline browser viewer is currently expanded inside the Assistant page. */
  suspended: boolean;
  /** Optional synchronous gate when a parent drawer/overlay sheet is currently open. */
  drawerOpen?: boolean;
}

export const AssistantInlineBrowserContext = createContext<AssistantInlineBrowserContextValue | null>(null);

export interface AiBrowserFloatingPiPProps {
  /** Optional explicit agent scope keys (e.g. `["__assistant__"]` inside PureAssistantStage). */
  scopeAgentKeys?: readonly string[];
  /** When true, only surface portals explicitly matching `scopeAgentKeys`. */
  strictScopeOnly?: boolean;
  /** Optional synchronous gate when a parent drawer/overlay sheet is currently open. */
  drawerOpen?: boolean;
}

export function AiBrowserFloatingPiP(props: AiBrowserFloatingPiPProps = {}) {
  const { scopeAgentKeys, strictScopeOnly = false } = props;
  const inlineBrowserCtx = useContext(AssistantInlineBrowserContext);
  const drawerOpen = Boolean(props.drawerOpen || inlineBrowserCtx?.drawerOpen);
  const suspendedByInline = Boolean(inlineBrowserCtx?.suspended);
  const toast = useToast();
  const itemsByKey = portalStore.use((s) => s.itemsByKey);
  const openSeqByKey = portalStore.use((s) => s.openSeqByKey);
  const localHostId = useLocalHostDeviceId();
  const overlaysOpen = overlayStore.use((s) => s.open);
  const modalStackCount = modalStackStore.use((s) => s.stack.length);

  const activeTab = shellStore.use((s) => scopeAgentKeys ? null : s.tabs.find((t) => t.id === s.active) ?? null);
  const modalOpen = shellStore.use((s) =>
    Boolean(s.browserHubOpen || s.settings || s.palette || s.peek || s.recoveryOpen),
  );
  const effectiveModalOpen = modalOpen || drawerOpen || modalStackCount > 0;

  const [nativeCefSurfaceCount, setNativeCefSurfaceCount] = useState<number>(() =>
    getNativeBrowserSurfaceCount(),
  );
  useEffect(() => {
    setNativeCefSurfaceCount(getNativeBrowserSurfaceCount());
    return subscribeNativeBrowserSurface(() => {
      setNativeCefSurfaceCount(getNativeBrowserSurfaceCount());
    });
  }, []);

  const [dismissedById, setDismissedById] = useState<Record<string, number>>({});
  const [dismissedHandoffAtById, setDismissedHandoffAtById] = useState<Record<string, number>>({});
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [manualSelectionBaselines, setManualSelectionBaselines] = useState<Record<string, number> | null>(null);
  const [collapsed, setCollapsed] = useState(false);
  const [box, setBox] = useState(INITIAL_BOX);
  const [dockSize, setDockSize] = useState<{ paneWidth: number; height: number } | null>(null);
  const cancelGesture = useRef<(() => void) | null>(null);
  const [busyAction, setBusyAction] = useState(false);
  const [docHidden, setDocHidden] = useState<boolean>(
    typeof document !== "undefined" ? Boolean(document.hidden) : false,
  );
  const rootRef = useRef<HTMLDivElement | null>(null);

  // Telemetry deduplication refs
  const lastShowSigRef = useRef<string>("");
  const lastVisibleRef = useRef<{
    portalId: string;
    spaceId: string;
    hostId: string;
    shownAt: number;
  } | null>(null);
  const lastMismatchKeysRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    if (typeof document === "undefined") return;
    const onVis = () => setDocHidden(Boolean(document.hidden));
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, []);

  const visibleLeaves = useMemo(
    () => (scopeAgentKeys ? [] : activeTab ? tabLeaves(activeTab) : []),
    [activeTab, scopeAgentKeys],
  );

  const activeAgentKeys = useMemo(() => {
    if (scopeAgentKeys) {
      return scopeAgentKeys.filter((k) => typeof k === "string" && k.trim().length > 0);
    }
    const keys: string[] = [];
    if (visibleLeaves.length > 0) {
      for (const leaf of visibleLeaves) {
        const c = leaf.content;
        if (
          (c.kind === "agent" || c.kind === "file" || c.kind === "diff" || c.kind === "portal") &&
          c.agentKey &&
          !keys.includes(c.agentKey)
        ) {
          keys.push(c.agentKey);
        }
      }
    } else if (activeTab && "agentKey" in activeTab && activeTab.agentKey) {
      keys.push(activeTab.agentKey);
    }
    return keys;
  }, [activeTab, scopeAgentKeys, visibleLeaves]);

  const nativeWebViewActive = browserSpacesStore.use(({ spaces }) => {
    if (!visibleLeaves.length || !native.browserSupported()) return false;
    for (const leaf of visibleLeaves) {
      const content = leaf.content;
      if (content.kind !== "web") continue;
      const sp = spaces.find((s) => s.id === content.browserSpaceId);
      const tab = sp?.tabs.find((t) => t.id === sp.activeTabId) ?? sp?.tabs[0];
      const url = (tab?.url ?? content.url ?? "").trim();
      if (/^https?:\/\//i.test(url)) return true;
    }
    return false;
  });

  const nativeSurfaceOccluded = nativeCefSurfaceCount > 0 || nativeWebViewActive;

  const portalList = useMemo(() => Object.values(itemsByKey), [itemsByKey]);

  // Clear local handoff-dismiss lock if a space exits handoff or emits a newer handoff timestamp
  useEffect(() => {
    setDismissedHandoffAtById((prev) => {
      const keys = Object.keys(prev);
      if (keys.length === 0) return prev;
      let changed = false;
      const next: Record<string, number> = { ...prev };
      for (const compositeKey of keys) {
        const it = itemsByKey[compositeKey];
        const effOwnership = it?.computerUse?.ownership ?? it?.aiBrowserOwnership;
        if (!it || effOwnership !== "agentHandoff" || it.updatedAt > prev[compositeKey]!) {
          delete next[compositeKey];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [itemsByKey]);

  const selection = useMemo(
    () =>
      selectFloatingAiBrowserItems<PortalItem & Record<string, unknown>>({
        portalItems: portalList as Array<PortalItem & Record<string, unknown>>,
        activeTab: scopeAgentKeys
          ? null
          : activeTab
            ? {
                id: activeTab.id,
                kind: activeTab.kind,
                ...("agentKey" in activeTab && activeTab.agentKey
                  ? { agentKey: activeTab.agentKey }
                  : {}),
                ...(activeTab.kind === "ai-browser"
                  ? { hostId: activeTab.hostId, spaceId: activeTab.spaceId }
                  : {}),
                ...(activeTab.kind === "portal"
                  ? {
                      hostId: activeTab.hostId,
                      ...(activeTab.activePortalId ? { activePortalId: activeTab.activePortalId } : {}),
                    }
                  : {}),
                ...(activeTab.kind === "web" ? { url: activeTab.url } : {}),
              }
            : null,
        visibleLeaves,
        activeAgentKeys,
        strictScopeOnly,
        dismissedById,
        openSeqById: openSeqByKey,
        overlaysOpen,
        modalOpen: effectiveModalOpen,
        nativeSurfaceOccluded,
      }),
    [
      activeAgentKeys,
      activeTab,
      dismissedById,
      effectiveModalOpen,
      nativeSurfaceOccluded,
      openSeqByKey,
      overlaysOpen,
      portalList,
      scopeAgentKeys,
      strictScopeOnly,
      visibleLeaves,
    ],
  );

  const suppressedByScope: SuppressedScopeEntry[] = useMemo(() => {
    const raw = (selection as { suppressedByScope?: SuppressedScopeEntry[] }).suppressedByScope;
    return Array.isArray(raw) ? raw : [];
  }, [selection]);

  const items = useMemo(
    () =>
      selection.items.filter((it) => {
        const effOwnership = it.computerUse?.ownership ?? it.aiBrowserOwnership;
        if (effOwnership !== "agentHandoff") return true;
        const compositeKey = makePortalKey(it.hostId, it.id);
        const hiddenAt = dismissedHandoffAtById[compositeKey] ?? dismissedHandoffAtById[it.id];
        return hiddenAt === undefined || it.updatedAt > hiddenAt;
      }),
    [dismissedHandoffAtById, selection.items],
  );

  const lastStickyActiveIdRef = useRef<string | null>(null);
  const prevActionAtByIdRef = useRef<Record<string, number>>({});
  const pillOrderMapRef = useRef<Map<string, number>>(new Map());
  const pillOrderSeqRef = useRef({ next: 0 });

  const orderedSpaceItems = useMemo(
    () => orderFloatingPipSpacePills(items, pillOrderMapRef.current, pillOrderSeqRef.current),
    [items],
  );

  const activeItem: PortalItem | null = useMemo(
    () =>
      resolveAutoFocusFloatingPipItem({
        items,
        prevActiveId: lastStickyActiveIdRef.current,
        userSelectedId: selectedId,
        manualActionBaselines: manualSelectionBaselines ?? undefined,
        prevActionAtById: prevActionAtByIdRef.current,
        getOwnership: (it) => it.computerUse?.ownership ?? it.aiBrowserOwnership,
        getActionAt: (it) => getFloatingPipAiActionAt(it),
        getHostId: (it) => it.hostId,
      }),
    [items, manualSelectionBaselines, selectedId],
  );
  const activeItemKey = activeItem ? makeFloatingPipItemKey(activeItem) : null;

  useLayoutEffect(() => {
    lastStickyActiveIdRef.current = activeItemKey;
    const nextActionMap: Record<string, number> = {};
    for (const it of items) {
      nextActionMap[makeFloatingPipItemKey(it)] = getFloatingPipAiActionAt(it);
    }
    prevActionAtByIdRef.current = nextActionMap;
  }, [activeItemKey, items]);

  useEffect(() => {
    if (selectedId && activeItemKey && activeItemKey !== selectedId) {
      setSelectedId(null);
      setManualSelectionBaselines(null);
    }
  }, [activeItemKey, selectedId]);

  // Ensure every newly opened AI Browser / OpenCU floating session starts expanded (never stuck collapsed).
  const lastOpenedPipSigRef = useRef<string>("");
  useEffect(() => {
    if (!activeItem) {
      lastOpenedPipSigRef.current = "";
      return;
    }
    const seq = selectPortalOpenSeq(portalStore.get(), activeItem.hostId, activeItem.id);
    const sig = `${makePortalKey(activeItem.hostId, activeItem.id)}:${seq}`;
    if (lastOpenedPipSigRef.current !== sig) {
      lastOpenedPipSigRef.current = sig;
      setCollapsed(false);
    }
  }, [activeItem, openSeqByKey]);

  const dockAgentKey = activeItem?.agentKey ?? activeAgentKeys[0] ?? FLOATING_DOCK_WORKSPACE_KEY;
  const activeSpaceKey = activeItem
    ? makeFloatingDockSpaceKey(
        activeItem.hostId,
        activeItem.aiBrowserSpaceId ?? activeItem.computerUse?.sessionId ?? activeItem.id,
      )
    : null;
  const isTucked = floatingDockStore.use((s) =>
    Boolean(s.tuckedByAgent[dockAgentKey] || (activeSpaceKey && isSpaceFloatingTucked(s, activeSpaceKey))),
  );
  const canDisplayPip = shouldRenderFloatingPip({
    hasActiveItem: Boolean(activeItem),
    modalOpen,
    overlaysOpen,
    modalStackCount,
    drawerOpen,
    isTucked,
    suspendedByInline,
    occludedByNative: selection.occludedByNative,
  });
  const totalOverlays = floatingDockStore.use((s) => {
    const activeTotal = countTotalActiveFloatingOverlays(s);
    const localLayer = s.layersByAgent[dockAgentKey];
    const localCount = (localLayer?.aiBrowserCount ?? 0) + (localLayer?.portalCount ?? 0);
    return Math.max(activeTotal, localCount, items.length);
  });
  const hasUrgentHandoff = useMemo(
    () => items.some((it) => (it.computerUse?.ownership ?? it.aiBrowserOwnership) === "agentHandoff"),
    [items],
  );
  const isDirect = liveStore.use((s) => Boolean(activeItem?.hostId && s.direct[activeItem.hostId]));
  const streamFps = previewFps(activeItem?.hostId, localHostId, isDirect);
  const portraitGuardRef = useRef<{ portalKey: string | null; guard: ReturnType<typeof createFrameDimensionGuard> }>({
    portalKey: null,
    guard: createFrameDimensionGuard(),
  });
  const isPortraitCu = portalStore.use((s) => {
    if (!activeItem?.computerUse) return false;
    const key = makePortalKey(activeItem.hostId, activeItem.id);
    if (portraitGuardRef.current.portalKey !== key) {
      portraitGuardRef.current = {
        portalKey: key,
        guard: createFrameDimensionGuard(),
      };
    }
    const frame = selectPortalFrame(s, activeItem.hostId, activeItem.id);
    const rawW =
      frame && frame.logicalWidth && frame.logicalWidth > 0
        ? frame.logicalWidth
        : frame && frame.width > 0
          ? frame.width
          : activeItem.width;
    const rawH =
      frame && frame.logicalHeight && frame.logicalHeight > 0
        ? frame.logicalHeight
        : frame && frame.height > 0
          ? frame.height
          : activeItem.height;
    let effW = rawW;
    let effH = rawH;
    if (typeof rawW === "number" && typeof rawH === "number" && rawW > 0 && rawH > 0) {
      const decision = portraitGuardRef.current.guard.evaluate({ width: rawW, height: rawH });
      if (decision.committed) {
        effW = decision.committed.width;
        effH = decision.committed.height;
      }
    }
    return isPortraitComputerUseFrame(activeItem.computerUse.platform, effW, effH);
  });
  const anchored = box.x === null || box.y === null;
  const preferred = box.resized ? box : isPortraitCu ? PIP_PORTRAIT : PIP_DEFAULT;
  const reportedDockHeight = collapsed || !anchored ? 0 : dockSize?.height ?? preferred.h;

  const activeSpaceKeys = useMemo(
    () =>
      items
        .map((it) =>
          makeFloatingDockSpaceKey(
            it.hostId,
            it.aiBrowserSpaceId ?? it.computerUse?.sessionId ?? it.id,
          ),
        )
        .filter((k): k is string => Boolean(k)),
    [items],
  );

  // Temporary occlusion hides the preview, not the handoff. Re-registering an
  // unchanged handoff would reopen a preview the user explicitly tucked away.
  const registeredDock = useRef<string | null>(null);
  useEffect(() => {
    if (suspendedByInline) {
      if (registeredDock.current) {
        clearFloatingAiBrowserLayer(registeredDock.current);
        registeredDock.current = null;
      }
      return;
    }
    if (modalOpen || overlaysOpen > 0 || selection.occludedByNative) return;
    if (drawerOpen || modalStackCount > 0) return;
    if (registeredDock.current && (!activeItem || registeredDock.current !== dockAgentKey)) {
      clearFloatingAiBrowserLayer(registeredDock.current);
      registeredDock.current = null;
    }
    if (!activeItem) return;
    registeredDock.current = dockAgentKey;
    updateFloatingAiBrowserLayer(dockAgentKey, {
      count: items.length,
      height: reportedDockHeight,
      expanded: !collapsed,
      urgentHandoff: hasUrgentHandoff,
      paneWidth: dockSize?.paneWidth ?? null,
      spaceKeys: activeSpaceKeys,
    });
  }, [
    activeItem,
    activeSpaceKeys,
    collapsed,
    dockAgentKey,
    effectiveModalOpen,
    hasUrgentHandoff,
    items.length,
    overlaysOpen,
    dockSize?.paneWidth,
    reportedDockHeight,
    selection.occludedByNative,
    suspendedByInline,
  ]);

  useEffect(() => {
    return () => {
      if (registeredDock.current) clearFloatingAiBrowserLayer(registeredDock.current);
    };
  }, []);

  // CSS computes the responsive/compact size and the intrinsic width of the folded title.
  // Measure the resulting border box in local CSS pixels, independent of ancestor animations.
  useIsomorphicLayoutEffect(() => {
    const el = rootRef.current;
    const parent = el?.parentElement;
    if (!el || !parent) return;
    let lastPane: { width: number; height: number } | null = null;
    let lastBox: FloatingPipBox | undefined;
    const measure = () => {
      const { width, height, rect } = readPipLayout(el, parent, box);
      const paneChanged = shouldCommitResizedMeasurement(lastPane, { width, height }, RESIZE_HYSTERESIS_PX);
      const boxChanged = shouldCommitResizedMeasurement(
        lastBox ? { width: lastBox.w, height: lastBox.h } : null,
        { width: rect.w, height: rect.h },
        RESIZE_HYSTERESIS_PX,
      );
      if (!paneChanged && !boxChanged) return;
      cancelGesture.current?.();
      lastPane = { width, height };
      lastBox = rect;
      // Own the two offsets only here. No React commit is needed to keep a shrinking pane safe.
      el.style.left = anchored ? "" : `${rect.x}px`;
      el.style.top = anchored ? "" : `${rect.y}px`;
      setDockSize((prev) =>
        prev &&
        !shouldCommitResizedMeasurement(
          { width: prev.paneWidth, height: prev.height },
          { width, height: rect.h },
          RESIZE_HYSTERESIS_PX,
        )
          ? prev
          : { paneWidth: width, height: rect.h },
      );
    };
    measure();
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    ro?.observe(parent);
    ro?.observe(el, { box: "border-box" });
    if (!ro) window.addEventListener("resize", measure);
    return () => {
      cancelGesture.current?.();
      ro?.disconnect();
      if (!ro) window.removeEventListener("resize", measure);
    };
  }, [activeItem?.id, activeItem?.hostId, anchored, box, collapsed, docHidden, isPortraitCu, isTucked, suspendedByInline]);

  // Subscribe live frames + parallel one-shot first frame when expanded, visible, unoccluded, untucked, and document visible
  useEffect(() => {
    if (!canDisplayPip || !activeItem || collapsed || docHidden) return;
    return startPipStreamWithFastFirstFrame({ hostId: activeItem.hostId, portalId: activeItem.id, fps: streamFps, maxWidth: PIP_STREAM_MAX_WIDTH, quality: PIP_STREAM_QUALITY, allowVideoCodecs: false, hasCachedFrame: Boolean(selectPortalFrame(portalStore.get(), activeItem.hostId, activeItem.id)), streamError: activeItem.streamError, subscribeFrames: subscribePortalFrames, captureOnce: capturePortalFrameOnce });
  }, [activeItem?.hostId, activeItem?.id, activeItem?.streamError, canDisplayPip, collapsed, docHidden, streamFps]);

  // Telemetry: browser.pip.scope_mismatch (edge-triggered per suppressed portal, never re-spammed per agent tab click)
  useEffect(() => {
    if (typeof window === "undefined") return;
    if (suppressedByScope.length === 0) {
      if (lastMismatchKeysRef.current.size > 0) lastMismatchKeysRef.current.clear();
      return;
    }
    const nextKeys = new Set<string>();
    for (const entry of suppressedByScope) {
      const sig = `${entry.hostId ?? ""}:${entry.id}|${entry.itemAgentKey ?? ""}`;
      nextKeys.add(sig);
      if (!lastMismatchKeysRef.current.has(sig)) {
        logPipEvent({
          event: "scope_mismatch",
          portalId: entry.id,
          spaceId: entry.spaceId,
          ...(entry.hostId ? { hostId: entry.hostId } : {}),
          itemAgentKey: entry.itemAgentKey,
          activeAgentKeys,
          suppressedCount: suppressedByScope.length,
          reason: entry.itemAgentKey ? "other_agent" : "unattributed",
        });
      }
    }
    lastMismatchKeysRef.current = nextKeys;
  }, [activeAgentKeys, suppressedByScope]);

  // Default strictly to floating upper-right (below `.v3-pane-head`) with zero full-height split column.
  const isDocked = false;

  // Telemetry: browser.pip.show & browser.pip.hide (strictly gated on canDisplayPip to prevent 21ms ghost flash)
  useEffect(() => {
    if (typeof window === "undefined") return;
    if (canDisplayPip && activeItem) {
      const effSpaceId = activeItem.aiBrowserSpaceId ?? activeItem.computerUse?.sessionId ?? "";
      const effOwnership = activeItem.computerUse?.ownership ?? activeItem.aiBrowserOwnership ?? "";
      const sig = `${makePortalKey(activeItem.hostId, activeItem.id)}:${effOwnership}`;
      if (lastShowSigRef.current !== sig) {
        lastShowSigRef.current = sig;
        logPipEvent({
          event: "show",
          portalId: activeItem.id,
          spaceId: effSpaceId,
          hostId: activeItem.hostId,
          itemAgentKey: activeItem.agentKey,
          activeAgentKeys,
          ownership: effOwnership,
          docked: isDocked,
          collapsed,
          reason: isDocked ? "docked" : "floating",
          detail: `tab=${activeTab?.kind ?? "none"}`,
        });
      }
      if (
        !lastVisibleRef.current ||
        lastVisibleRef.current.portalId !== activeItem.id ||
        lastVisibleRef.current.hostId !== activeItem.hostId
      ) {
        lastVisibleRef.current = {
          portalId: activeItem.id,
          spaceId: effSpaceId,
          hostId: activeItem.hostId,
          shownAt: Date.now(),
        };
      }
      return;
    }

    lastShowSigRef.current = "";
    const prev = lastVisibleRef.current;
    if (!prev) return;
    lastVisibleRef.current = null;
    const dwellMs = Math.max(0, Date.now() - prev.shownAt);
    const openedInTab = visibleLeaves.some(
      (l) =>
        l.content.kind === "ai-browser" &&
        l.content.hostId === prev.hostId &&
        l.content.spaceId === prev.spaceId,
    );
    const prevCompositeKey = makePortalKey(prev.hostId, prev.portalId);
    const wasSuppressed = suppressedByScope.some(
      (s) => s.id === prev.portalId && (!s.hostId || s.hostId === prev.hostId),
    );
    const liveItem = selectPortalItem(portalStore.get(), prev.hostId, prev.portalId);
    const reason =
      effectiveModalOpen || overlaysOpen > 0
        ? "modal_open"
        : isTucked
          ? "tucked"
          : suspendedByInline
            ? "inline_suspended"
            : selection.occludedByNative
              ? "native_occluded"
              : dismissedById[prevCompositeKey] !== undefined ||
                  dismissedById[prev.portalId] !== undefined ||
                  dismissedHandoffAtById[prevCompositeKey] !== undefined ||
                  dismissedHandoffAtById[prev.portalId] !== undefined
                ? "dismissed"
                : openedInTab
                  ? "opened_in_tab"
                  : wasSuppressed
                    ? "scope_mismatch"
                    : liveItem?.aiBrowserOwnership === "user"
                      ? "ownership_user"
                      : "destroyed";
    logPipEvent({
      event: "hide",
      portalId: prev.portalId,
      spaceId: prev.spaceId,
      hostId: prev.hostId,
      reason,
      detail: `dwellMs=${dwellMs}`,
    });
  }, [
    activeAgentKeys,
    activeItem,
    activeTab,
    canDisplayPip,
    collapsed,
    dismissedById,
    dismissedHandoffAtById,
    effectiveModalOpen,
    isDocked,
    isTucked,
    itemsByKey,
    overlaysOpen,
    selection.occludedByNative,
    suppressedByScope,
    suspendedByInline,
    visibleLeaves,
  ]);

  const emitPipAction = useCallback(
    (
      action:
        | "dismiss"
        | "tuck"
        | "collapse"
        | "expand"
        | "expand_tab"
        | "takeover"
        | "resume"
        | "switch_space"
        | "switch_subtab"
        | "drag_end"
        | "resize_end"
        | "snap_dock",
      item: PortalItem | null,
      extra?: { w?: number; h?: number },
    ) => {
      if (typeof window === "undefined" || !item) return;
      logPipEvent({
        event: "action",
        action,
        portalId: item.id,
        spaceId: item.aiBrowserSpaceId ?? "",
        hostId: item.hostId,
        ownership: item.aiBrowserOwnership ?? "",
        ...(extra?.w !== undefined || extra?.h !== undefined
          ? { detail: `${extra?.w ?? 0}x${extra?.h ?? 0}` }
          : {}),
      });
    },
    [],
  );

  const cachedPages = browserHubCacheStore.use((s) => {
    if (!activeItem?.aiBrowserSpaceId || activeItem.computerUse) return undefined;
    return s.spacesByHost[activeItem.hostId]?.find((sp) => sp.id === activeItem.aiBrowserSpaceId)?.pages;
  });
  const activePages: BrowserTabBadgeInput[] = useMemo(() => {
    if (!activeItem) return [];
    const fromPortal = readPortalAiBrowserPages(activeItem);
    if (fromPortal.length > 0) return fromPortal;
    if (cachedPages?.length) return cachedPages;
    return [
      {
        label: activeItem.aiBrowserPageLabel || "p1",
        title: activeItem.title || "",
        url: activeItem.url || "",
        active: true,
      },
    ];
  }, [activeItem, cachedPages]);

  const handleExpandTab = useCallback(() => {
    if (!activeItem) return;
    if (inlineBrowserCtx?.openInline) {
      emitPipAction("expand_tab", activeItem);
      inlineBrowserCtx.openInline(activeItem, { takeover: false });
      return;
    }
    const displayTitle = formatPortalDisplayTitle(activeItem);
    if (activeItem.computerUse) {
      emitPipAction("expand_tab", activeItem);
      const resolvedAgentKey = activeItem.agentKey || `cu:${activeItem.computerUse.sessionId}`;
      openPortalTab(activeItem.hostId, resolvedAgentKey, displayTitle, {
        activePortalId: activeItem.id,
      });
      return;
    }
    if (!activeItem.aiBrowserSpaceId) return;
    emitPipAction("expand_tab", activeItem);
    openAiBrowserTab(activeItem.hostId, activeItem.aiBrowserSpaceId, displayTitle, {
      portalId: activeItem.id,
    });
  }, [activeItem, emitPipAction, inlineBrowserCtx]);

  const recordManualFocus = useCallback(
    (portalKey: string) => {
      const baselines: Record<string, number> = {};
      for (const it of items) {
        baselines[makeFloatingPipItemKey(it)] = getFloatingPipAiActionAt(it);
      }
      setSelectedId(portalKey);
      setManualSelectionBaselines(baselines);
    },
    [items],
  );

  const handleToggleOwnership = useCallback(async () => {
    if (!activeItem || busyAction) return;
    const cu = activeItem.computerUse;
    if (cu) {
      if (cu.ownership === "stoppedByPerson") return;
      const isAgentOwned = cu.ownership === "agentWorking" || cu.ownership === "agentHandoff";
      if (!isAgentOwned && cu.ownership !== "user") return;
      const op = isAgentOwned ? "takeover" : "resume";
      emitPipAction(op, activeItem);
      if (op === "takeover") recordManualFocus(makeFloatingPipItemKey(activeItem));
      setBusyAction(true);
      try {
        if (op === "takeover") {
          await rpcCall(activeItem.hostId, "cu.takeover", {
            sessionId: cu.sessionId,
            actor: "user",
          });
          if (inlineBrowserCtx?.openInline) {
            inlineBrowserCtx.openInline(activeItem, { takeover: true });
          } else {
            const resolvedAgentKey = activeItem.agentKey || `cu:${cu.sessionId}`;
            openPortalTab(activeItem.hostId, resolvedAgentKey, formatPortalDisplayTitle(activeItem), {
              activePortalId: activeItem.id,
            });
          }
        } else {
          await rpcCall(activeItem.hostId, "cu.resume", {
            sessionId: cu.sessionId,
            actor: "user",
          });
        }
      } catch (err) {
        toast(
          `${op === "takeover" ? "接管" : "交还 AI"}失败：${err instanceof Error ? err.message : String(err)}`,
          true,
        );
      } finally {
        setBusyAction(false);
      }
      return;
    }
    if (!activeItem.aiBrowserSpaceId) return;
    const isAgentOwned =
      activeItem.aiBrowserOwnership === "agentWorking" ||
      activeItem.aiBrowserOwnership === "agentHandoff";
    const op = isAgentOwned ? "takeover" : "resume";
    emitPipAction(op, activeItem);
    if (op === "takeover") recordManualFocus(makeFloatingPipItemKey(activeItem));
    setBusyAction(true);
    try {
      await rpcCall(activeItem.hostId, "browser.act", {
        op,
        actor: "user",
        spaceId: activeItem.aiBrowserSpaceId,
      });
      if (op === "takeover") {
        if (inlineBrowserCtx?.openInline) {
          inlineBrowserCtx.openInline(activeItem, { takeover: true });
        } else {
          openAiBrowserTab(
            activeItem.hostId,
            activeItem.aiBrowserSpaceId,
            formatPortalDisplayTitle(activeItem),
            { portalId: activeItem.id },
          );
        }
      }
    } catch (err) {
      toast(
        `${op === "takeover" ? "接管" : "交还 AI"}失败：${err instanceof Error ? err.message : String(err)}`,
        true,
      );
    } finally {
      setBusyAction(false);
    }
  }, [activeItem, busyAction, emitPipAction, inlineBrowserCtx, recordManualFocus, toast]);

  const handleStopComputerUse = useCallback(async () => {
    const cu = activeItem?.computerUse;
    if (!activeItem || !cu || busyAction) return;
    setBusyAction(true);
    try {
      await rpcCall(activeItem.hostId, "cu.stop", {
        sessionId: cu.sessionId,
        actor: "user",
      });
    } catch (err) {
      toast(`停止失败：${err instanceof Error ? err.message : String(err)}`, true);
    } finally {
      setBusyAction(false);
    }
  }, [activeItem, busyAction, toast]);

  const handleSelectPage = useCallback(
    async (page: BrowserTabBadgeItem) => {
      if (!activeItem?.aiBrowserSpaceId) return;
      emitPipAction("switch_subtab", activeItem);
      try {
        await rpcCall(activeItem.hostId, "browser.act", {
          op: "tabs",
          tabAction: "switch",
          actor: "user",
          spaceId: activeItem.aiBrowserSpaceId,
          page: page.label,
        });
      } catch (err) {
        toast(`切换标签失败：${err instanceof Error ? err.message : String(err)}`, true);
      }
    },
    [activeItem, emitPipAction, toast],
  );

  const handleDismiss = useCallback(() => {
    if (!activeItem) return;
    emitPipAction("dismiss", activeItem);
    const compositeKey = makePortalKey(activeItem.hostId, activeItem.id);
    const seq = selectPortalOpenSeq(portalStore.get(), activeItem.hostId, activeItem.id) || Date.now();
    setDismissedById((prev) => ({ ...prev, [compositeKey]: seq }));
    const effOwnership = activeItem.computerUse?.ownership ?? activeItem.aiBrowserOwnership;
    if (effOwnership === "agentHandoff") {
      setDismissedHandoffAtById((prev) => ({ ...prev, [compositeKey]: activeItem.updatedAt }));
    }
    // Pressing × permanently closes and destroys the portal surface (and its backing OpenCU / AI Browser session on hostd)
    // so stopped or finished floating windows never reappear across tab switches.
    void closePortalSurface(activeItem.hostId, activeItem.id);
  }, [activeItem, emitPipAction]);

  function startGesture(e: React.PointerEvent<HTMLDivElement>, edge?: PipResizeEdge) {
    if (e.button !== 0 || cancelGesture.current || (edge && collapsed)) return;
    if ((e.target as Element).closest("button")) return;
    const el = rootRef.current;
    const parent = el?.parentElement;
    if (!el || !parent) return;
    e.preventDefault();
    e.stopPropagation();
    const { width, height, rect } = readPipLayout(el, parent, box);
    if (!rect.w || !rect.h) return;
    const { clientX, clientY, pointerId, currentTarget } = e;
    const project = (dx: number, dy: number) => edge
      ? resizeFloatingPipBox(rect, edge, dx, dy, width, height, isPortraitCu)
      : clampFloatingPipBox({ ...rect, x: rect.x + dx, y: rect.y + dy }, width, height, { measured: true });
    let moved = false;
    const preview = createPipPreview((dx, dy) => {
      const next = project(dx, dy);
      const move = `translate3d(${next.x - rect.x}px, ${next.y - rect.y}px, 0)`;
      // Preview resize in the compositor too. The live stage gets its real new size only once.
      el.style.transform = edge ? `${move} scale(${next.w / rect.w}, ${next.h / rect.h})` : move;
    });
    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      const dx = ev.clientX - clientX;
      const dy = ev.clientY - clientY;
      if (!moved && !edge && Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return;
      moved = true;
      preview.move(dx, dy);
    };
    const cancel = () => {
      cancelGesture.current = null;
      preview.cancel();
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      window.removeEventListener("blur", cancel);
      currentTarget.removeEventListener("lostpointercapture", onCancel);
      if (currentTarget.hasPointerCapture?.(pointerId)) currentTarget.releasePointerCapture(pointerId);
      el.style.transform = "";
      delete el.dataset.gesturing;
    };
    const onCancel = (ev: PointerEvent) => {
      if (ev.pointerId === pointerId) cancel();
    };
    const onUp = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      cancel();
      const dx = ev.clientX - clientX;
      const dy = ev.clientY - clientY;
      if (!moved && Math.hypot(dx, dy) < (edge ? 1 : DRAG_THRESHOLD_PX)) return;
      // A pointerup can arrive before the pending frame. Never commit a stale preview.
      const next = project(dx, dy);
      setBox(edge ? { ...next, resized: true } : { ...box, x: next.x, y: next.y });
      emitPipAction(edge ? "resize_end" : "drag_end", activeItem, next);
    };
    if (e.nativeEvent.isTrusted) currentTarget.setPointerCapture?.(pointerId);
    cancelGesture.current = cancel;
    cancelActivePipMotion(el);
    el.dataset.gesturing = edge ?? "drag";
    currentTarget.addEventListener("lostpointercapture", onCancel);
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    window.addEventListener("blur", cancel);
  }

  // Mirror `.aib-pip:not(.is-docked):not([style*="left:"])` onto `.v3-main` via explicit class
  // instead of a costly `.v3-main:has(> .aib-pip...)` ancestor selector in terminal.css.
  const isFloatingTopRightPip = Boolean(
    canDisplayPip && !isTucked && !suspendedByInline && !isDocked && (box.x === null || box.y === null),
  );

  const pendingFlipRef = useRef<{ rect: PipRectLike; durationMs: number; easing: string } | null>(null);
  const wasTuckedRef = useRef<boolean>(Boolean(isTucked));
  const tuckExitCancelRef = useRef<(() => void) | null>(null);

  const capturePipFlip = useCallback((durationMs: number, easing: string) => {
    const el = rootRef.current;
    if (!el || el.dataset.gesturing) return;
    const r = el.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) {
      pendingFlipRef.current = {
        rect: { left: r.left, top: r.top, width: r.width, height: r.height },
        durationMs,
        easing,
      };
    }
  }, []);

  const triggerAnimatedTuck = useCallback((commit: () => void) => {
    tuckExitCancelRef.current?.();
    tuckExitCancelRef.current = animatePipTuckExit(rootRef.current, () => {
      tuckExitCancelRef.current = null;
      commit();
    });
  }, []);

  useEffect(() => {
    return () => {
      tuckExitCancelRef.current?.();
      cancelActivePipMotion(rootRef.current);
    };
  }, []);

  useIsomorphicLayoutEffect(() => {
    const prevTucked = wasTuckedRef.current;
    wasTuckedRef.current = Boolean(isTucked);
    if (!canDisplayPip || !activeItem) return;
    const el = rootRef.current;
    if (!el) return;
    const notifyStageRecheck = () => {
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent(PORTAL_STAGE_RECHECK_EVENT));
      }
    };
    const origin = !isDocked && (box.x === null || box.y === null) ? "top right" : "top left";
    if (prevTucked && !isTucked) {
      return animatePipRestoreEnter(el, origin, notifyStageRecheck);
    }
    const pending = pendingFlipRef.current;
    if (pending) {
      pendingFlipRef.current = null;
      return animatePipFlip(el, pending.rect, {
        durationMs: pending.durationMs,
        easing: pending.easing,
        origin,
        onSettled: notifyStageRecheck,
      });
    }
  }, [activeItem, box.x, box.y, canDisplayPip, collapsed, isDocked, isTucked]);

  useIsomorphicLayoutEffect(() => {
    if (!isFloatingTopRightPip) return;
    const mainEl = rootRef.current?.closest(".v3-main") ?? null;
    if (!mainEl) return;
    const token = Symbol("aib-pip-floating");
    acquireFloatingAibPipClass(mainEl, token);
    return () => {
      releaseFloatingAibPipClass(mainEl, token);
    };
  }, [isFloatingTopRightPip]);

  if (!activeItem || isTucked || suspendedByInline) return null;
  if (!canDisplayPip) return null;

  const cu = activeItem.computerUse;
  const effectiveOwnership = cu ? cu.ownership : activeItem.aiBrowserOwnership;
  const isHandoff = effectiveOwnership === "agentHandoff";
  const isWorking = effectiveOwnership === "agentWorking";
  const isUser = effectiveOwnership === "user";
  const isStopped = effectiveOwnership === "stoppedByPerson";
  const statusLabel = isStopped
    ? "已紧急停止"
    : isHandoff
      ? "等你接管"
      : isWorking
        ? "AI 操作中"
        : "已接管";
  const displayTitle = cu?.targetApp ? `${cu.targetApp}` : formatPortalDisplayTitle(activeItem);
  const hostLabel = formatHostLabel(activeItem.url);
  const isFloatingBelowHead = !isDocked && anchored;
  const inlineStyle = collapsed ? undefined : { width: preferred.w, height: preferred.h };

  const cuModeLabel = cu ? formatComputerUseModeLabel(cu.platform, cu.mode, cu.displayId) : "";
  const cuSecondaryMeta = cu ? resolvePipSecondaryMetaText({ displayTitle, modeLabel: cuModeLabel, targetApp: cu.targetApp, statusText: cu.statusText }) : null;
  return (
    <aside
      ref={rootRef}
      className={`aib-pip${isWorking ? " is-working" : ""}${isHandoff ? " is-handoff" : ""}${
        isUser ? " is-user" : ""
      }${isStopped ? " is-stopped" : ""}${isPortraitCu ? " is-portrait" : ""}${
        isDocked ? " is-docked" : ""
      }${isFloatingBelowHead ? " is-below-head" : ""}${collapsed ? " is-collapsed" : ""}`}
      data-resized={box.resized || undefined}
      style={inlineStyle}
      aria-label={cu ? "桌面操作实时浮窗" : "AI 浏览器实时浮窗"}
      data-testid="ai-browser-floating-pip"
      data-ownership={effectiveOwnership ?? "idle"}
      data-layout={isDocked ? "docked" : "floating"}
      data-kind={cu ? "computer-use" : "ai-browser"}
    >
      <div className="aib-pip-shell">
        <div
          className="aib-pip-head"
          onPointerDown={(ev) => startGesture(ev)}
          onClick={(ev) => {
            if (collapsed && !(ev.target as HTMLElement | null)?.closest(".aib-pip-actions")) {
              capturePipFlip(PIP_EXPAND_DURATION_MS, PIP_EXPAND_EASING);
              setCollapsed(false);
              emitPipAction("expand", activeItem);
            }
          }}
          onDoubleClick={() => {
            capturePipFlip(PIP_SNAP_DOCK_DURATION_MS, PIP_EXPAND_EASING);
            setBox(INITIAL_BOX);
            emitPipAction("snap_dock", activeItem);
          }}
        >
          <div className="aib-pip-title-group">
            <span
              className={`aib-pip-status${isWorking ? " is-working" : ""}${isHandoff ? " is-handoff" : ""}${
                isUser ? " is-user" : ""
              }${isStopped ? " is-stopped" : ""}`}
            >
              <span className="aib-pip-status-dot" aria-hidden="true" />
              {statusLabel}
            </span>
            <PocketTooltip label={cu?.targetApp || formatPortalTooltipTitle(activeItem)}>
              <span className="aib-pip-title" tabIndex={0}>{displayTitle}</span>
            </PocketTooltip>
          </div>
          <div className="aib-pip-actions">
            {totalOverlays > 1 ? (
              <PocketHintButton
                type="button"
                className="aib-pip-btn is-tuck-all"
                tooltip="全部收进顶栏"
                aria-label="全部收起"
                data-testid="aib-pip-tuck-all-btn"
                onClick={() => {
                  emitPipAction("tuck", activeItem);
                  const spaceKeys = items
                    .map((it) =>
                      makeFloatingDockSpaceKey(
                        it.hostId,
                        it.aiBrowserSpaceId ?? it.computerUse?.sessionId ?? it.id,
                      ),
                    )
                    .filter((k): k is string => Boolean(k));
                  triggerAnimatedTuck(() => tuckAll(spaceKeys));
                }}
              >
                <span>全部收起</span>
              </PocketHintButton>
            ) : null}
            <PocketHintButton
              type="button"
              className="aib-pip-btn is-icon"
              tooltip="收进顶栏（点顶栏「展开浮窗」一键还原）"
              aria-label="收入顶栏（不遮挡）"
              data-testid="aib-pip-tuck-btn"
              onClick={() => {
                emitPipAction("tuck", activeItem);
                triggerAnimatedTuck(() => {
                  setAgentFloatingTucked(dockAgentKey, true);
                  if (activeSpaceKey) setSpaceFloatingTucked(activeSpaceKey, true, dockAgentKey);
                });
              }}
            >
              <Minimize2 size={12} />
            </PocketHintButton>
            <PocketHintButton
              type="button"
              className="aib-pip-btn is-icon"
              tooltip={collapsed ? "展开小窗" : "在原处折叠"}
              aria-label={collapsed ? "展开浮窗" : "收起"}
              onClick={() => {
                const nextCollapsed = !collapsed;
                capturePipFlip(
                  nextCollapsed ? PIP_COLLAPSE_DURATION_MS : PIP_EXPAND_DURATION_MS,
                  nextCollapsed ? PIP_COLLAPSE_EASING : PIP_EXPAND_EASING,
                );
                emitPipAction(nextCollapsed ? "collapse" : "expand", activeItem);
                setCollapsed(nextCollapsed);
              }}
            >
              {collapsed ? <ChevronDown size={13} /> : <ChevronUp size={13} />}
            </PocketHintButton>
            <PocketHintButton
              type="button"
              className="aib-pip-btn is-icon"
              tooltip="销毁并关闭浮窗"
              aria-label="关闭浮窗"
              onClick={handleDismiss}
            >
              <X size={13} />
            </PocketHintButton>
          </div>
        </div>

        {!collapsed ? (
          <>
            <div className="aib-pip-subrow">
              {orderedSpaceItems.length > 1 ? (
                <div className="aib-pip-spaces" aria-label="活跃浮窗会话">
                  {orderedSpaceItems.map((sp, idx) => {
                    const spKey = makeFloatingPipItemKey(sp);
                    return (
                      <PocketHintButton
                        key={spKey}
                        type="button"
                        className={`aib-pip-space-pill mono${spKey === activeItemKey ? " is-active" : ""}`}
                        tooltip={formatPortalTooltipTitle(sp)}
                        onClick={() => {
                          recordManualFocus(spKey);
                          emitPipAction("switch_space", sp);
                        }}
                      >
                        #{idx + 1}
                      </PocketHintButton>
                    );
                  })}
                </div>
              ) : cu ? (
                <span className="aib-pip-mode-pill" title={cuModeLabel}>
                  {cuModeLabel}
                </span>
              ) : (
                <span className="aib-pip-url mono" title={formatPortalTooltipTitle(activeItem)}>
                  {hostLabel || activeItem.aiBrowserSpaceId || "AI 浏览器"}
                </span>
              )}
              {cu ? (
                <div className="aib-pip-cu-meta">
                  {orderedSpaceItems.length > 1 ? (
                    <span className="aib-pip-mode-pill" title={cuModeLabel}>
                      {cuModeLabel}
                    </span>
                  ) : null}
                  {cu.consentPending ? (
                    <span
                      className="aib-pip-consent"
                      title={cu.consentPending.windowTitle || cu.consentPending.app}
                    >
                      <AlertTriangle size={11} />
                      <span>等待授权 · {cu.consentPending.app}</span>
                    </span>
                  ) : cuSecondaryMeta ? (
                    <span className="aib-pip-url mono" title={cuSecondaryMeta}>
                      {cuSecondaryMeta}
                    </span>
                  ) : null}
                </div>
              ) : (
                <BrowserTabIndexStrip
                  pages={activePages}
                  maxVisible={6}
                  aiWorking={isWorking || isHandoff}
                  compact
                  onSelectPage={handleSelectPage}
                  ariaLabel="AI 浏览器浮窗标签页"
                />
              )}
            </div>

            <div
              className={`aib-pip-stage${inlineBrowserCtx?.openInline ? " is-inline-clickable" : ""}`}
              title={inlineBrowserCtx?.openInline ? "点击在当前助理页直接展开查看与操作" : undefined}
              onClick={inlineBrowserCtx?.openInline ? handleExpandTab : undefined}
            >
              <PipPreviewStage
                key={makePortalKey(activeItem.hostId, activeItem.id)}
                item={activeItem}
                hidden={docHidden}
                streamFps={streamFps}
              />
            </div>

            <div className="aib-pip-foot">
              <button
                type="button"
                className="aib-pip-btn is-primary"
                onClick={handleExpandTab}
              >
                <ExternalLink size={12} />
                <span>{inlineBrowserCtx?.openInline ? "页内查看" : cu ? "展开" : "展开标签"}</span>
              </button>
              <div className="aib-pip-actions">
                {cu && isStopped ? (
                  <span
                    className="aib-pip-stopped-note"
                    data-testid="aib-pip-stopped-note"
                    title="会话已由人工急停锁定，不可交还 AI，请重新发起会话"
                  >
                    <OctagonX size={11} />
                    <span>已急停 · 不可交还 AI</span>
                  </span>
                ) : (
                  <button
                    type="button"
                    className="aib-pip-btn"
                    disabled={busyAction}
                    onClick={handleToggleOwnership}
                  >
                    {isWorking || isHandoff ? <Hand size={12} /> : <Play size={12} />}
                    <span>{isWorking || isHandoff ? "接管" : "交还 AI"}</span>
                  </button>
                )}
                {cu ? (
                  !isStopped ? (
                    <button
                      type="button"
                      className="aib-pip-btn is-danger"
                      disabled={busyAction}
                      onClick={handleStopComputerUse}
                    >
                      <OctagonX size={12} />
                      <span>停止</span>
                    </button>
                  ) : null
                ) : (
                  <>
                    <button
                      type="button"
                      className="aib-pip-btn"
                      onClick={() => {
                        capturePipFlip(PIP_COLLAPSE_DURATION_MS, PIP_COLLAPSE_EASING);
                        emitPipAction("collapse", activeItem);
                        setCollapsed(true);
                      }}
                    >
                      <span>收起</span>
                    </button>
                    <button
                      type="button"
                      className="aib-pip-btn"
                      onClick={handleDismiss}
                    >
                      <span>关闭浮窗</span>
                    </button>
                  </>
                )}
              </div>
            </div>
          </>
        ) : null}
      </div>

      {!collapsed
        ? (["n", "s", "e", "w", "ne", "nw", "se", "sw"] as const).map((edge) => (
            <div
              key={edge}
              className={`aib-pip-resize aib-pip-resize-${edge}`}
              onPointerDown={(ev) => startGesture(ev, edge)}
            />
          ))
        : null}
    </aside>
  );
}
