import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  Globe,
  Hand,
  Minimize2,
  Monitor,
  OctagonX,
  Play,
  Smartphone,
  X,
} from "lucide-react";
import type { BrowserSpaceOwnership, PortalInputAction, PortalItem } from "@herdr-pocket/protocol";
import {
  formatComputerUseModeLabel,
  getNativeBrowserSurfaceCount,
  isPortraitComputerUseFrame,
  selectFloatingAiBrowserItems,
  subscribeNativeBrowserSurface,
} from "../lib/aiBrowserPip";
import { useBrowserSpaces } from "../lib/browserSpaces";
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
  setAgentFloatingTucked,
  tuckAll,
  updateFloatingAiBrowserLayer,
} from "../lib/floatingDock";
import { useLocalHostDeviceId } from "../lib/fonts";
import { previewFps } from "../lib/previewFrames";
import { native } from "../lib/native";
import {
  closePortalSurface,
  formatPortalDisplayTitle,
  formatPortalTooltipTitle,
  portalStore,
  subscribePortalFrames,
} from "../lib/portalClient";
import type { ContainedFrameRect } from "../lib/portalStageCoords";
import { rpcCall } from "../lib/relay";
import { openAiBrowserTab, openPortalTab, shellStore, tabLeaves } from "../shell/shellStore";
import {
  AI_CURSOR_STALE_MS,
  AiBrowserCursorOverlay,
  isAiCursorOverlayVisible,
} from "./AiBrowserCursorOverlay";
import { browserHubCacheStore } from "./BrowserSpacesHub";
import { BrowserTabIndexStrip } from "./BrowserTabIndexStrip";
import { overlayStore, PocketHintButton, PocketTooltip, useToast } from "./PocketUI";
import { PortalRemoteStage } from "./PortalRemoteStage";
import "../styles/ai-browser-pip.css";

const PIP_DEFAULT_W = 352;
const PIP_DEFAULT_H = 248;
const PIP_PORTRAIT_W = 224;
const PIP_PORTRAIT_H = 400;
const PIP_MIN_W = 264;
const PIP_PORTRAIT_MIN_W = 200;
const PIP_MIN_H = 188;
const PIP_MAX_W = 720;
const PIP_MAX_H = 560;
const PIP_MARGIN = 10;
const PIP_STREAM_MAX_WIDTH = 960;
const PIP_STREAM_QUALITY = 72;
const ZERO_PAN = { x: 0, y: 0 };
const EMPTY_MODS: string[] = [];
const NOOP = () => {};
const NOOP_INPUT = (_input: PortalInputAction) => {};

type ResizeEdge = "n" | "s" | "e" | "w" | "ne" | "nw" | "se" | "sw";

interface PipBox {
  x: number | null;
  y: number | null;
  w: number;
  h: number;
  resized?: boolean;
}

interface SuppressedScopeEntry {
  id: string;
  spaceId: string;
  itemAgentKey?: string;
}

function clamp(v: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.max(min, Math.min(max, v));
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
 * Workspace-level Floating / Docked AI Browser mini-window mounted inside
 * `.v3-main` (`ShellWork.tsx`). Docks cleanly beside the active pane on wide
 * viewports (`>= 680px`) with zero occlusion, strictly scopes attributed
 * `agentWorking` spaces to the active agent instance, renders the unified
 * `<AiBrowserCursorOverlay surface="pip" />` inside `<PortalRemoteStage>`
 * strictly WITHOUT `onViewportChange`, and yields cleanly to OS-native browser
 * surfaces without touching `overlayStore`.
 */
export interface AiBrowserFloatingPiPProps {
  /** Optional explicit agent scope keys (e.g. `["__assistant__"]` inside PureAssistantStage). */
  scopeAgentKeys?: readonly string[];
  /** When true, only surface portals explicitly matching `scopeAgentKeys`. */
  strictScopeOnly?: boolean;
}

export function AiBrowserFloatingPiP(props: AiBrowserFloatingPiPProps = {}) {
  const { scopeAgentKeys, strictScopeOnly = false } = props;
  const toast = useToast();
  const itemsById = portalStore.use((s) => s.itemsById);
  const openSeqById = portalStore.use((s) => s.openSeqById);
  const localHostId = useLocalHostDeviceId();
  const overlaysOpen = overlayStore.use((s) => s.open);
  const spacesByHost = browserHubCacheStore.use((s) => s.spacesByHost);
  const nativeSpaces = useBrowserSpaces().spaces;

  const activeTab = shellStore.use((s) => s.tabs.find((t) => t.id === s.active) ?? null);
  const modalOpen = shellStore.use((s) =>
    Boolean(s.browserHubOpen || s.settings || s.palette || s.peek),
  );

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
  const [collapsed, setCollapsed] = useState(false);
  const [box, setBox] = useState<PipBox>({ x: null, y: null, w: PIP_DEFAULT_W, h: PIP_DEFAULT_H });
  const [parentDims, setParentDims] = useState<{ w: number; h: number } | null>(null);
  const [gesturing, setGesturing] = useState(false);
  const [busyAction, setBusyAction] = useState(false);
  const [cursorTick, setCursorTick] = useState<number>(() => Date.now());
  const [docHidden, setDocHidden] = useState<boolean>(
    typeof document !== "undefined" ? Boolean(document.hidden) : false,
  );
  const rootRef = useRef<HTMLDivElement | null>(null);
  const boxRef = useRef(box);
  boxRef.current = box;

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

  const nativeWebViewActive = useMemo(() => {
    if (!native.browserSupported()) return false;
    for (const leaf of visibleLeaves) {
      const content = leaf.content;
      if (content.kind !== "web") continue;
      const sp = nativeSpaces.find((s) => s.id === content.browserSpaceId);
      const tab = sp?.tabs.find((t) => t.id === sp.activeTabId) ?? sp?.tabs[0];
      const url = (tab?.url ?? content.url ?? "").trim();
      if (/^https?:\/\//i.test(url)) return true;
    }
    return false;
  }, [nativeSpaces, visibleLeaves]);

  const nativeSurfaceOccluded = nativeCefSurfaceCount > 0 || nativeWebViewActive;

  const portalList = useMemo(() => Object.values(itemsById), [itemsById]);

  // Clear local handoff-dismiss lock if a space exits handoff or emits a newer handoff timestamp
  useEffect(() => {
    setDismissedHandoffAtById((prev) => {
      const keys = Object.keys(prev);
      if (keys.length === 0) return prev;
      let changed = false;
      const next: Record<string, number> = { ...prev };
      for (const id of keys) {
        const it = itemsById[id];
        const effOwnership = it?.computerUse?.ownership ?? it?.aiBrowserOwnership;
        if (!it || effOwnership !== "agentHandoff" || it.updatedAt > prev[id]!) {
          delete next[id];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [itemsById]);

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
        openSeqById,
        overlaysOpen,
        modalOpen,
        nativeSurfaceOccluded,
      }),
    [
      activeAgentKeys,
      activeTab,
      dismissedById,
      modalOpen,
      nativeSurfaceOccluded,
      openSeqById,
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
        const hiddenAt = dismissedHandoffAtById[it.id];
        return hiddenAt === undefined || it.updatedAt > hiddenAt;
      }),
    [dismissedHandoffAtById, selection.items],
  );

  const activeItem: PortalItem | null = useMemo(() => {
    if (items.length === 0) return null;
    if (selectedId) {
      const match = items.find((it) => it.id === selectedId);
      if (match) return match;
    }
    return items[0] ?? null;
  }, [items, selectedId]);

  // Ensure every newly opened AI Browser / OpenCU floating session starts expanded (never stuck collapsed).
  const lastOpenedPipSigRef = useRef<string>("");
  useEffect(() => {
    if (!activeItem) {
      lastOpenedPipSigRef.current = "";
      return;
    }
    const seq = openSeqById[activeItem.id] ?? 0;
    const sig = `${activeItem.id}:${seq}`;
    if (lastOpenedPipSigRef.current !== sig) {
      lastOpenedPipSigRef.current = sig;
      setCollapsed(false);
    }
  }, [activeItem, openSeqById]);

  const activeCursor = activeItem?.computerUse ? activeItem.computerUse.cursor : activeItem?.aiBrowserCursor;
  const activeEffectiveOwnership = activeItem?.computerUse
    ? activeItem.computerUse.ownership
    : activeItem?.aiBrowserOwnership;

  const dockAgentKey = activeItem?.agentKey ?? activeAgentKeys[0] ?? FLOATING_DOCK_WORKSPACE_KEY;
  const isTucked = floatingDockStore.use((s) => Boolean(s.tuckedByAgent[dockAgentKey]));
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
  const activeLiveFrame = portalStore.use((s) => activeItem ? s.framesById[activeItem.id] : undefined);
  const streamFps = previewFps(activeItem?.hostId, localHostId);
  const activeFrameW = (activeLiveFrame?.width && activeLiveFrame.width > 0 ? activeLiveFrame.width : activeItem?.width) ?? 0;
  const activeFrameH = (activeLiveFrame?.height && activeLiveFrame.height > 0 ? activeLiveFrame.height : activeItem?.height) ?? 0;
  const isPortraitCuActive = Boolean(
    activeItem?.computerUse && isPortraitComputerUseFrame(activeItem.computerUse.platform, activeFrameW, activeFrameH),
  );
  const reportedDockHeight =
    collapsed || (box.x !== null && box.y !== null)
      ? 0
      : box.resized
        ? box.h
        : isPortraitCuActive
          ? PIP_PORTRAIT_H
          : box.h;

  // Temporary occlusion hides the preview, not the handoff. Re-registering an
  // unchanged handoff would reopen a preview the user explicitly tucked away.
  const registeredDock = useRef<string | null>(null);
  useEffect(() => {
    if (modalOpen || overlaysOpen > 0 || selection.occludedByNative) return;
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
      paneWidth: parentDims?.w ?? null,
    });
  }, [
    activeItem,
    collapsed,
    dockAgentKey,
    hasUrgentHandoff,
    items.length,
    modalOpen,
    overlaysOpen,
    parentDims?.w,
    reportedDockHeight,
    selection.occludedByNative,
  ]);

  useEffect(() => {
    return () => {
      if (registeredDock.current) clearFloatingAiBrowserLayer(registeredDock.current);
    };
  }, []);

  // Keep cursor freshness tick aligned with active cursor so Stage telemetry updates on fade
  useEffect(() => {
    const c = activeCursor;
    if (!c || activeEffectiveOwnership !== "agentWorking" || collapsed || isTucked || docHidden) return;
    const now = Date.now();
    setCursorTick(now);
    const remaining = AI_CURSOR_STALE_MS - Math.max(0, now - c.at);
    if (remaining <= 0) return;
    const t = setTimeout(() => setCursorTick(Date.now()), remaining + 32);
    return () => clearTimeout(t);
  }, [activeCursor?.at, activeEffectiveOwnership, collapsed, docHidden, isTucked]);

  // Measure `.v3-main` parent to clamp floating size & dragged/resized coordinates
  useEffect(() => {
    if (typeof ResizeObserver === "undefined") return;
    const el = rootRef.current;
    const parent = (el?.parentElement ?? el?.offsetParent) as HTMLElement | null;
    if (!parent) return;
    const measure = () => {
      const rect = parent.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setParentDims((prev) => {
          const w = Math.round(rect.width);
          const h = Math.round(rect.height);
          return prev && prev.w === w && prev.h === h ? prev : { w, h };
        });
      }
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(parent);
    return () => ro.disconnect();
  }, [activeItem?.id, collapsed, isTucked]);

  // Subscribe live frames ONLY when expanded, visible, unoccluded, untucked, and document visible
  useEffect(() => {
    if (!activeItem || collapsed || isTucked || selection.occludedByNative || docHidden) return;
    return subscribePortalFrames(activeItem.hostId, activeItem.id, {
      fps: streamFps,
      maxWidth: PIP_STREAM_MAX_WIDTH,
      quality: PIP_STREAM_QUALITY,
    });
  }, [activeItem?.hostId, activeItem?.id, collapsed, docHidden, isTucked, selection.occludedByNative, streamFps]);

  // Telemetry: browser.pip.scope_mismatch (deduped by portalId + activeAgentKeys)
  useEffect(() => {
    if (typeof window === "undefined") return;
    if (suppressedByScope.length === 0) {
      if (lastMismatchKeysRef.current.size > 0) lastMismatchKeysRef.current.clear();
      return;
    }
    const keysSig = activeAgentKeys.slice().sort().join(",");
    const nextKeys = new Set<string>();
    for (const entry of suppressedByScope) {
      const sig = `${entry.id}|${keysSig}`;
      nextKeys.add(sig);
      if (!lastMismatchKeysRef.current.has(sig)) {
        logPipEvent({
          event: "scope_mismatch",
          portalId: entry.id,
          spaceId: entry.spaceId,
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

  // Telemetry: browser.pip.show & browser.pip.hide
  useEffect(() => {
    if (typeof window === "undefined") return;
    if (activeItem) {
      const effSpaceId = activeItem.aiBrowserSpaceId ?? activeItem.computerUse?.sessionId ?? "";
      const effOwnership = activeItem.computerUse?.ownership ?? activeItem.aiBrowserOwnership ?? "";
      const sig = `${activeItem.id}:${effOwnership}`;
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
      if (!lastVisibleRef.current || lastVisibleRef.current.portalId !== activeItem.id) {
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
    const wasSuppressed = suppressedByScope.some((s) => s.id === prev.portalId);
    const liveItem = itemsById[prev.portalId];
    const reason =
      modalOpen || overlaysOpen > 0
        ? "modal_open"
        : selection.occludedByNative
          ? "native_occluded"
          : dismissedById[prev.portalId] !== undefined || dismissedHandoffAtById[prev.portalId] !== undefined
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
    collapsed,
    dismissedById,
    dismissedHandoffAtById,
    isDocked,
    itemsById,
    modalOpen,
    overlaysOpen,
    selection.occludedByNative,
    suppressedByScope,
    visibleLeaves,
  ]);

  const emitPipAction = useCallback(
    (
      action:
        | "dismiss"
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

  const activeItemRef = useRef(activeItem);
  activeItemRef.current = activeItem;

  const activePages: BrowserTabBadgeInput[] = useMemo(() => {
    if (!activeItem) return [];
    const fromPortal = readPortalAiBrowserPages(activeItem);
    if (fromPortal.length > 0) return fromPortal;
    const spaceId = activeItem.aiBrowserSpaceId;
    if (spaceId) {
      const cachedSpace = (spacesByHost[activeItem.hostId] ?? []).find((s) => s.id === spaceId);
      if (cachedSpace && Array.isArray(cachedSpace.pages) && cachedSpace.pages.length > 0) {
        return cachedSpace.pages;
      }
    }
    return [
      {
        label: activeItem.aiBrowserPageLabel || "p1",
        title: activeItem.title || "",
        url: activeItem.url || "",
        active: true,
      },
    ];
  }, [activeItem, spacesByHost]);

  const handleExpandTab = useCallback(() => {
    if (!activeItem) return;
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
  }, [activeItem, emitPipAction]);

  const handleToggleOwnership = useCallback(async () => {
    if (!activeItem || busyAction) return;
    const cu = activeItem.computerUse;
    if (cu) {
      if (cu.ownership === "stoppedByPerson") return;
      const isAgentOwned = cu.ownership === "agentWorking" || cu.ownership === "agentHandoff";
      if (!isAgentOwned && cu.ownership !== "user") return;
      const op = isAgentOwned ? "takeover" : "resume";
      emitPipAction(op, activeItem);
      setBusyAction(true);
      try {
        if (op === "takeover") {
          await rpcCall(activeItem.hostId, "cu.takeover", {
            sessionId: cu.sessionId,
            actor: "user",
          });
          const resolvedAgentKey = activeItem.agentKey || `cu:${cu.sessionId}`;
          openPortalTab(activeItem.hostId, resolvedAgentKey, formatPortalDisplayTitle(activeItem), {
            activePortalId: activeItem.id,
          });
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
    setBusyAction(true);
    try {
      await rpcCall(activeItem.hostId, "browser.act", {
        op,
        actor: "user",
        spaceId: activeItem.aiBrowserSpaceId,
      });
      if (op === "takeover") {
        openAiBrowserTab(
          activeItem.hostId,
          activeItem.aiBrowserSpaceId,
          formatPortalDisplayTitle(activeItem),
          { portalId: activeItem.id },
        );
      }
    } catch (err) {
      toast(
        `${op === "takeover" ? "接管" : "交还 AI"}失败：${err instanceof Error ? err.message : String(err)}`,
        true,
      );
    } finally {
      setBusyAction(false);
    }
  }, [activeItem, busyAction, emitPipAction, toast]);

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
    const seq = openSeqById[activeItem.id] ?? Date.now();
    setDismissedById((prev) => ({ ...prev, [activeItem.id]: seq }));
    const effOwnership = activeItem.computerUse?.ownership ?? activeItem.aiBrowserOwnership;
    if (effOwnership === "agentHandoff") {
      setDismissedHandoffAtById((prev) => ({ ...prev, [activeItem.id]: activeItem.updatedAt }));
    }
    // Pressing × permanently closes and destroys the portal surface (and its backing OpenCU / AI Browser session on hostd)
    // so stopped or finished floating windows never reappear across tab switches.
    void closePortalSurface(activeItem.hostId, activeItem.id);
  }, [activeItem, emitPipAction, openSeqById]);

  const isPortraitCuRef = useRef(false);

  const startDrag = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      if ((e.target as HTMLElement)?.closest("button")) return;
      const el = rootRef.current;
      const parent = (el?.parentElement ?? el?.offsetParent) as HTMLElement | null;
      if (!el || !parent) return;
      e.preventDefault();
      const parentRect = parent.getBoundingClientRect();
      const elRect = el.getBoundingClientRect();
      const startX = e.clientX;
      const startY = e.clientY;
      const origX = elRect.left - parentRect.left;
      const origY = elRect.top - parentRect.top;
      let moved = false;
      setGesturing(true);

      const onMove = (ev: PointerEvent) => {
        const dx = ev.clientX - startX;
        const dy = ev.clientY - startY;
        if (!moved && Math.hypot(dx, dy) < 3) return;
        moved = true;
        const maxX = Math.max(PIP_MARGIN, parentRect.width - elRect.width - PIP_MARGIN);
        const maxY = Math.max(PIP_MARGIN, parentRect.height - elRect.height - PIP_MARGIN);
        setBox((prev) => ({
          ...prev,
          x: Math.round(clamp(origX + dx, PIP_MARGIN, maxX)),
          y: Math.round(clamp(origY + dy, PIP_MARGIN, maxY)),
        }));
      };
      const onUp = () => {
        setGesturing(false);
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
        if (moved) {
          emitPipAction("drag_end", activeItemRef.current, {
            w: boxRef.current.w,
            h: boxRef.current.h,
          });
        }
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    },
    [emitPipAction],
  );

  const startResize = useCallback(
    (edge: ResizeEdge, e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0 || collapsed) return;
      const el = rootRef.current;
      const parent = (el?.parentElement ?? el?.offsetParent) as HTMLElement | null;
      if (!el || !parent) return;
      e.preventDefault();
      e.stopPropagation();
      const parentRect = parent.getBoundingClientRect();
      const elRect = el.getBoundingClientRect();
      const startX = e.clientX;
      const startY = e.clientY;
      const origLeft = elRect.left - parentRect.left;
      const origTop = elRect.top - parentRect.top;
      const origW = elRect.width;
      const origH = elRect.height;
      const minW = isPortraitCuRef.current ? PIP_PORTRAIT_MIN_W : PIP_MIN_W;
      setGesturing(true);

      const onMove = (ev: PointerEvent) => {
        const dx = ev.clientX - startX;
        const dy = ev.clientY - startY;
        const maxW = Math.min(PIP_MAX_W, Math.max(minW, parentRect.width - PIP_MARGIN * 2));
        const maxH = Math.min(PIP_MAX_H, Math.max(PIP_MIN_H, parentRect.height - PIP_MARGIN * 2));
        let nextLeft = origLeft;
        let nextTop = origTop;
        let nextW = origW;
        let nextH = origH;

        if (edge.includes("e")) {
          nextW = clamp(origW + dx, minW, Math.min(maxW, parentRect.width - origLeft - PIP_MARGIN));
        }
        if (edge.includes("w")) {
          const right = origLeft + origW;
          nextW = clamp(origW - dx, minW, Math.min(maxW, right - PIP_MARGIN));
          nextLeft = right - nextW;
        }
        if (edge.includes("s")) {
          nextH = clamp(origH + dy, PIP_MIN_H, Math.min(maxH, parentRect.height - origTop - PIP_MARGIN));
        }
        if (edge.includes("n")) {
          const bottom = origTop + origH;
          nextH = clamp(origH - dy, PIP_MIN_H, Math.min(maxH, bottom - PIP_MARGIN));
          nextTop = bottom - nextH;
        }
        setBox({
          x: Math.round(nextLeft),
          y: Math.round(nextTop),
          w: Math.round(nextW),
          h: Math.round(nextH),
          resized: true,
        });
      };
      const onUp = () => {
        setGesturing(false);
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
        emitPipAction("resize_end", activeItemRef.current, {
          w: boxRef.current.w,
          h: boxRef.current.h,
        });
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    },
    [collapsed, emitPipAction],
  );

  const renderPipCursorOverlay = useCallback(
    (stageRect: ContainedFrameRect) => {
      if (!activeItem) return null;
      const cu = activeItem.computerUse;
      const cursor = cu ? cu.cursor : activeItem.aiBrowserCursor;
      const rawOwnership = cu ? cu.ownership : activeItem.aiBrowserOwnership;
      const cursorOwnership: BrowserSpaceOwnership | undefined =
        rawOwnership === "stoppedByPerson" ? "user" : rawOwnership;
      return (
        <AiBrowserCursorOverlay
          cursor={cursor}
          ownership={cursorOwnership}
          stageRect={stageRect}
          surface="pip"
          spaceId={activeItem.aiBrowserSpaceId ?? cu?.sessionId}
          portalId={activeItem.id}
          pageKey={activeItem.aiBrowserPageLabel}
          hidden={collapsed || docHidden}
        />
      );
    },
    [activeItem, collapsed, docHidden],
  );

  // Mirror `.aib-pip:not(.is-docked):not([style*="left:"])` onto `.v3-main` via explicit class
  // instead of a costly `.v3-main:has(> .aib-pip...)` ancestor selector in terminal.css.
  const isFloatingTopRightPip = Boolean(
    activeItem && !isTucked && !isDocked && (box.x === null || box.y === null),
  );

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

  if (!activeItem || isTucked) return null;

  const cu = activeItem.computerUse;
  const effectiveOwnership = cu ? cu.ownership : activeItem.aiBrowserOwnership;
  const cursorOwnership: BrowserSpaceOwnership | undefined =
    effectiveOwnership === "stoppedByPerson" ? "user" : effectiveOwnership;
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
  const liveFrame = activeLiveFrame;
  const frameW = (liveFrame?.width && liveFrame.width > 0 ? liveFrame.width : activeItem.width) ?? 0;
  const frameH = (liveFrame?.height && liveFrame.height > 0 ? liveFrame.height : activeItem.height) ?? 0;
  const isPortraitCu = Boolean(cu && isPortraitComputerUseFrame(cu.platform, frameW, frameH));
  isPortraitCuRef.current = isPortraitCu;

  const showPipGhostCursor = isAiCursorOverlayVisible({
    cursor: activeCursor,
    ownership: cursorOwnership,
    hidden: collapsed || docHidden,
    nowMs: cursorTick,
  });

  const isFloatingBelowHead = !isDocked && box.x === null && box.y === null;

  const inlineStyle: React.CSSProperties = {};
  const minW = isPortraitCu ? PIP_PORTRAIT_MIN_W : PIP_MIN_W;
  let resolvedW = box.w;
  let resolvedH = box.h;
  if (!collapsed) {
    const maxW = parentDims ? Math.max(minW, parentDims.w - 24) : PIP_MAX_W;
    const maxH = parentDims ? Math.max(PIP_MIN_H, parentDims.h - 56) : PIP_MAX_H;
    if (box.resized) {
      resolvedW = clamp(box.w, minW, maxW);
      resolvedH = clamp(box.h, PIP_MIN_H, maxH);
    } else if (isPortraitCu) {
      resolvedW = Math.min(PIP_PORTRAIT_W, maxW);
      resolvedH = Math.min(PIP_PORTRAIT_H, maxH);
    } else {
      const responsiveW = parentDims
        ? Math.min(box.w, Math.max(PIP_MIN_W, Math.round(parentDims.w * 0.34)))
        : box.w;
      resolvedW = Math.min(responsiveW, maxW);
      resolvedH = Math.min(box.h, maxH);
    }
    inlineStyle.width = resolvedW;
    inlineStyle.height = resolvedH;
  }
  if (box.x !== null && box.y !== null) {
    const clampedX = parentDims
      ? clamp(box.x, PIP_MARGIN, Math.max(PIP_MARGIN, parentDims.w - (collapsed ? 240 : resolvedW) - PIP_MARGIN))
      : box.x;
    const clampedY = parentDims
      ? clamp(box.y, PIP_MARGIN, Math.max(PIP_MARGIN, parentDims.h - (collapsed ? 40 : resolvedH) - PIP_MARGIN))
      : box.y;
    inlineStyle.left = clampedX;
    inlineStyle.top = clampedY;
    inlineStyle.right = "auto";
  }

  const cuModeLabel = cu ? formatComputerUseModeLabel(cu.platform, cu.mode, cu.displayId) : "";
  const stagePlaceholder = (
    <div className="aib-pip-placeholder">
      {cu ? (
        cu.platform === "android" ? (
          <Smartphone size={18} />
        ) : (
          <Monitor size={18} />
        )
      ) : (
        <Globe size={18} />
      )}
      <span>
        {cu
          ? cu.statusText || "正在连接桌面操作实时画面…"
          : activeItem.aiBrowserStatusText || "正在连接 AI 浏览器实时画面…"}
      </span>
    </div>
  );

  return (
    <aside
      ref={rootRef}
      className={`aib-pip${isWorking ? " is-working" : ""}${isHandoff ? " is-handoff" : ""}${
        isUser ? " is-user" : ""
      }${isStopped ? " is-stopped" : ""}${isPortraitCu ? " is-portrait" : ""}${
        isDocked ? " is-docked" : ""
      }${isFloatingBelowHead ? " is-below-head" : ""}${collapsed ? " is-collapsed" : ""}${
        gesturing ? " is-gesturing" : ""
      }`}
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
          onPointerDown={startDrag}
          onDoubleClick={() => {
            setBox({ x: null, y: null, w: PIP_DEFAULT_W, h: PIP_DEFAULT_H, resized: false });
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
                  emitPipAction("collapse", activeItem);
                  tuckAll();
                }}
              >
                <span>全部收起</span>
              </PocketHintButton>
            ) : null}
            <PocketHintButton
              type="button"
              className="aib-pip-btn is-icon"
              tooltip="收进顶栏"
              aria-label="收入顶栏（不遮挡）"
              data-testid="aib-pip-tuck-btn"
              onClick={() => {
                emitPipAction("collapse", activeItem);
                setAgentFloatingTucked(dockAgentKey, true);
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
                setCollapsed((v) => {
                  emitPipAction(v ? "expand" : "collapse", activeItem);
                  return !v;
                });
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
              {items.length > 1 ? (
                <div className="aib-pip-spaces" aria-label="活跃浮窗会话">
                  {items.map((sp, idx) => (
                    <PocketHintButton
                      key={sp.id}
                      type="button"
                      className={`aib-pip-space-pill mono${sp.id === activeItem.id ? " is-active" : ""}`}
                      tooltip={formatPortalTooltipTitle(sp)}
                      onClick={() => {
                        setSelectedId(sp.id);
                        emitPipAction("switch_space", sp);
                      }}
                    >
                      #{idx + 1}
                    </PocketHintButton>
                  ))}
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
                  {items.length > 1 ? (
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
                  ) : cu.targetApp ? (
                    <span className="aib-pip-url mono" title={cu.targetApp}>
                      {cu.targetApp}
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

            <div className="aib-pip-stage">
              <PortalRemoteStage
                item={activeItem}
                frame={liveFrame}
                controlMode="view"
                showRemoteCursor={false}
                hasExternalGhostPointer={showPipGhostCursor}
                agentCursorActive={showPipGhostCursor}
                zoom={1}
                pan={ZERO_PAN}
                onPanChange={NOOP}
                onZoomChange={NOOP}
                latchedMods={EMPTY_MODS}
                onConsumeLatchedMods={NOOP}
                onSendInput={NOOP_INPUT}
                renderStageOverlay={renderPipCursorOverlay}
                targetFps={streamFps}
                placeholder={stagePlaceholder}
              />
            </div>

            <div className="aib-pip-foot">
              <button
                type="button"
                className="aib-pip-btn is-primary"
                onClick={handleExpandTab}
              >
                <ExternalLink size={12} />
                <span>{cu ? "展开" : "展开标签"}</span>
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
              onPointerDown={(ev) => startResize(edge, ev)}
            />
          ))
        : null}
    </aside>
  );
}
