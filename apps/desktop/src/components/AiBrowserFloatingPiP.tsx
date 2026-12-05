import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronUp, ExternalLink, Globe, Hand, Play, X } from "lucide-react";
import type { PortalInputAction, PortalItem } from "@herdr-pocket/protocol";
import {
  getNativeBrowserSurfaceCount,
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
import { native } from "../lib/native";
import {
  formatPortalDisplayTitle,
  portalStore,
  subscribePortalFrames,
} from "../lib/portalClient";
import type { ContainedFrameRect } from "../lib/portalStageCoords";
import { rpcCall } from "../lib/relay";
import { openAiBrowserTab, shellStore, tabLeaves } from "../shell/shellStore";
import {
  AI_CURSOR_STALE_MS,
  AiBrowserCursorOverlay,
  isAiCursorOverlayVisible,
} from "./AiBrowserCursorOverlay";
import { browserHubCacheStore } from "./BrowserSpacesHub";
import { BrowserTabIndexStrip } from "./BrowserTabIndexStrip";
import { overlayStore, useToast } from "./PocketUI";
import { PortalRemoteStage } from "./PortalRemoteStage";
import "../styles/ai-browser-pip.css";

const PIP_DEFAULT_W = 344;
const PIP_DEFAULT_H = 256;
const PIP_MIN_W = 264;
const PIP_MIN_H = 188;
const PIP_MAX_W = 720;
const PIP_MAX_H = 560;
const PIP_MARGIN = 10;
const PIP_DOCK_MIN_PARENT_W = 680;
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

/**
 * Workspace-level Floating / Docked AI Browser mini-window mounted inside
 * `.v3-main` (`ShellWork.tsx`). Docks cleanly beside the active pane on wide
 * viewports (`>= 680px`) with zero occlusion, strictly scopes attributed
 * `agentWorking` spaces to the active agent instance, renders the unified
 * `<AiBrowserCursorOverlay surface="pip" />` inside `<PortalRemoteStage>`
 * strictly WITHOUT `onViewportChange`, and yields cleanly to OS-native browser
 * surfaces without touching `overlayStore`.
 */
export function AiBrowserFloatingPiP() {
  const toast = useToast();
  const itemsById = portalStore.use((s) => s.itemsById);
  const openSeqById = portalStore.use((s) => s.openSeqById);
  const framesById = portalStore.use((s) => s.framesById);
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

  const visibleLeaves = useMemo(() => (activeTab ? tabLeaves(activeTab) : []), [activeTab]);

  const activeAgentKeys = useMemo(() => {
    const keys: string[] = [];
    if (activeTab && "agentKey" in activeTab && activeTab.agentKey) {
      keys.push(activeTab.agentKey);
    }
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
    return keys;
  }, [activeTab, visibleLeaves]);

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
        if (!it || it.aiBrowserOwnership !== "agentHandoff" || it.updatedAt > prev[id]!) {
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
        activeTab: activeTab
          ? {
              id: activeTab.id,
              kind: activeTab.kind,
              ...("agentKey" in activeTab && activeTab.agentKey
                ? { agentKey: activeTab.agentKey }
                : {}),
              ...(activeTab.kind === "ai-browser"
                ? { hostId: activeTab.hostId, spaceId: activeTab.spaceId }
                : {}),
              ...(activeTab.kind === "web" ? { url: activeTab.url } : {}),
            }
          : null,
        visibleLeaves,
        activeAgentKeys,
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
        if (it.aiBrowserOwnership !== "agentHandoff") return true;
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

  // Keep cursor freshness tick aligned with activeItem.aiBrowserCursor so Stage telemetry updates on fade
  useEffect(() => {
    const c = activeItem?.aiBrowserCursor;
    if (!c || activeItem?.aiBrowserOwnership !== "agentWorking" || collapsed || docHidden) return;
    const now = Date.now();
    setCursorTick(now);
    const remaining = AI_CURSOR_STALE_MS - Math.max(0, now - c.at);
    if (remaining <= 0) return;
    const t = setTimeout(() => setCursorTick(Date.now()), remaining + 32);
    return () => clearTimeout(t);
  }, [activeItem?.aiBrowserCursor?.at, activeItem?.aiBrowserOwnership, collapsed, docHidden]);

  // Measure `.v3-main` parent to compute docked width & clamp dragged/resized coordinates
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
  }, [activeItem?.id, collapsed]);

  // Subscribe live frames ONLY when expanded, visible, unoccluded, and document visible
  useEffect(() => {
    if (!activeItem || collapsed || selection.occludedByNative || docHidden) return;
    return subscribePortalFrames(activeItem.hostId, activeItem.id, {
      fps: 15,
      maxWidth: 640,
      quality: 55,
    });
  }, [activeItem?.hostId, activeItem?.id, collapsed, docHidden, selection.occludedByNative]);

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

  const isDocked =
    !collapsed &&
    box.x === null &&
    box.y === null &&
    (parentDims === null || parentDims.w >= PIP_DOCK_MIN_PARENT_W);

  // Telemetry: browser.pip.show & browser.pip.hide
  useEffect(() => {
    if (typeof window === "undefined") return;
    if (activeItem) {
      const sig = `${activeItem.id}:${activeItem.aiBrowserOwnership ?? ""}`;
      if (lastShowSigRef.current !== sig) {
        lastShowSigRef.current = sig;
        logPipEvent({
          event: "show",
          portalId: activeItem.id,
          spaceId: activeItem.aiBrowserSpaceId ?? "",
          hostId: activeItem.hostId,
          itemAgentKey: activeItem.agentKey,
          activeAgentKeys,
          ownership: activeItem.aiBrowserOwnership ?? "",
          docked: isDocked,
          collapsed,
          reason: isDocked ? "docked" : "floating",
          detail: `tab=${activeTab?.kind ?? "none"}`,
        });
      }
      if (!lastVisibleRef.current || lastVisibleRef.current.portalId !== activeItem.id) {
        lastVisibleRef.current = {
          portalId: activeItem.id,
          spaceId: activeItem.aiBrowserSpaceId ?? "",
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
    if (!activeItem?.aiBrowserSpaceId) return;
    emitPipAction("expand_tab", activeItem);
    const displayTitle = formatPortalDisplayTitle(activeItem);
    openAiBrowserTab(activeItem.hostId, activeItem.aiBrowserSpaceId, displayTitle, {
      portalId: activeItem.id,
    });
  }, [activeItem, emitPipAction]);

  const handleToggleOwnership = useCallback(async () => {
    if (!activeItem?.aiBrowserSpaceId || busyAction) return;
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
    if (activeItem.aiBrowserOwnership === "agentHandoff") {
      setDismissedHandoffAtById((prev) => ({ ...prev, [activeItem.id]: activeItem.updatedAt }));
    }
  }, [activeItem, emitPipAction, openSeqById]);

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
      setGesturing(true);

      const onMove = (ev: PointerEvent) => {
        const dx = ev.clientX - startX;
        const dy = ev.clientY - startY;
        const maxW = Math.min(PIP_MAX_W, Math.max(PIP_MIN_W, parentRect.width - PIP_MARGIN * 2));
        const maxH = Math.min(PIP_MAX_H, Math.max(PIP_MIN_H, parentRect.height - PIP_MARGIN * 2));
        let nextLeft = origLeft;
        let nextTop = origTop;
        let nextW = origW;
        let nextH = origH;

        if (edge.includes("e")) {
          nextW = clamp(origW + dx, PIP_MIN_W, Math.min(maxW, parentRect.width - origLeft - PIP_MARGIN));
        }
        if (edge.includes("w")) {
          const right = origLeft + origW;
          nextW = clamp(origW - dx, PIP_MIN_W, Math.min(maxW, right - PIP_MARGIN));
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
      return (
        <AiBrowserCursorOverlay
          cursor={activeItem.aiBrowserCursor}
          ownership={activeItem.aiBrowserOwnership}
          stageRect={stageRect}
          surface="pip"
          spaceId={activeItem.aiBrowserSpaceId}
          portalId={activeItem.id}
          pageKey={activeItem.aiBrowserPageLabel}
          hidden={collapsed || docHidden}
        />
      );
    },
    [activeItem, collapsed, docHidden],
  );

  if (!activeItem) return null;

  const isHandoff = activeItem.aiBrowserOwnership === "agentHandoff";
  const isWorking = activeItem.aiBrowserOwnership === "agentWorking";
  const isUser = activeItem.aiBrowserOwnership === "user";
  const statusLabel = isHandoff ? "等你接管" : isWorking ? "AI 操作中" : "已接管";
  const displayTitle = formatPortalDisplayTitle(activeItem);
  const hostLabel = formatHostLabel(activeItem.url);
  const liveFrame = framesById[activeItem.id];
  const showPipGhostCursor = isAiCursorOverlayVisible({
    cursor: activeItem.aiBrowserCursor,
    ownership: activeItem.aiBrowserOwnership,
    hidden: collapsed || docHidden,
    nowMs: cursorTick,
  });

  const isFloatingBelowHead = !isDocked && box.x === null && box.y === null;

  const inlineStyle: React.CSSProperties = {};
  if (!collapsed) {
    const maxW = parentDims ? Math.max(PIP_MIN_W, parentDims.w - 24) : PIP_MAX_W;
    const maxH = parentDims ? Math.max(PIP_MIN_H, parentDims.h - 20) : PIP_MAX_H;
    const targetW = isDocked && parentDims
      ? Math.min(box.w, Math.round(clamp(parentDims.w * 0.3, PIP_MIN_W, PIP_DEFAULT_W)))
      : Math.min(box.w, maxW);
    inlineStyle.width = targetW;
    inlineStyle.height = Math.min(box.h, maxH);
  }
  if (box.x !== null && box.y !== null) {
    const clampedX = parentDims
      ? clamp(box.x, PIP_MARGIN, Math.max(PIP_MARGIN, parentDims.w - (collapsed ? 240 : box.w) - PIP_MARGIN))
      : box.x;
    const clampedY = parentDims
      ? clamp(box.y, PIP_MARGIN, Math.max(PIP_MARGIN, parentDims.h - (collapsed ? 40 : box.h) - PIP_MARGIN))
      : box.y;
    inlineStyle.left = clampedX;
    inlineStyle.top = clampedY;
    inlineStyle.right = "auto";
  }

  const stagePlaceholder = (
    <div className="aib-pip-placeholder">
      <Globe size={18} />
      <span>{activeItem.aiBrowserStatusText || "正在连接 AI 浏览器实时画面…"}</span>
    </div>
  );

  return (
    <aside
      ref={rootRef}
      className={`aib-pip${isWorking ? " is-working" : ""}${isHandoff ? " is-handoff" : ""}${
        isUser ? " is-user" : ""
      }${isDocked ? " is-docked" : ""}${isFloatingBelowHead ? " is-below-head" : ""}${
        collapsed ? " is-collapsed" : ""
      }${gesturing ? " is-gesturing" : ""}`}
      style={inlineStyle}
      aria-label="AI 浏览器实时浮窗"
      data-testid="ai-browser-floating-pip"
      data-ownership={activeItem.aiBrowserOwnership ?? "idle"}
      data-layout={isDocked ? "docked" : "floating"}
    >
      <div className="aib-pip-shell">
        <div
          className="aib-pip-head"
          onPointerDown={startDrag}
          onDoubleClick={() => {
            setBox((prev) => ({ ...prev, x: null, y: null }));
            emitPipAction("snap_dock", activeItem);
          }}
          title="拖动自由浮动，双击停靠右侧不遮挡"
        >
          <div className="aib-pip-title-group">
            <span
              className={`aib-pip-status${isWorking ? " is-working" : ""}${isHandoff ? " is-handoff" : ""}${
                isUser ? " is-user" : ""
              }`}
            >
              <span className="aib-pip-status-dot" aria-hidden="true" />
              {statusLabel}
            </span>
            <span className="aib-pip-title" title={activeItem.url || displayTitle}>
              {displayTitle}
            </span>
          </div>
          <div className="aib-pip-actions">
            <button
              type="button"
              className="aib-pip-btn is-icon"
              title={collapsed ? "展开浮窗" : "收起"}
              aria-label={collapsed ? "展开浮窗" : "收起"}
              onClick={() => {
                setCollapsed((v) => {
                  emitPipAction(v ? "expand" : "collapse", activeItem);
                  return !v;
                });
              }}
            >
              {collapsed ? <ChevronDown size={13} /> : <ChevronUp size={13} />}
            </button>
            <button
              type="button"
              className="aib-pip-btn is-icon"
              title="关闭浮窗"
              aria-label="关闭浮窗"
              onClick={handleDismiss}
            >
              <X size={13} />
            </button>
          </div>
        </div>

        {!collapsed ? (
          <>
            <div className="aib-pip-subrow">
              {items.length > 1 ? (
                <div className="aib-pip-spaces" aria-label="活跃 AI 浏览器空间">
                  {items.map((sp, idx) => (
                    <button
                      key={sp.id}
                      type="button"
                      className={`aib-pip-space-pill mono${sp.id === activeItem.id ? " is-active" : ""}`}
                      title={formatPortalDisplayTitle(sp)}
                      onClick={() => {
                        setSelectedId(sp.id);
                        emitPipAction("switch_space", sp);
                      }}
                    >
                      #{idx + 1}
                    </button>
                  ))}
                </div>
              ) : (
                <span className="aib-pip-url mono" title={activeItem.url || displayTitle}>
                  {hostLabel || activeItem.aiBrowserSpaceId || "AI 浏览器"}
                </span>
              )}
              <BrowserTabIndexStrip
                pages={activePages}
                maxVisible={6}
                aiWorking={isWorking || isHandoff}
                compact
                onSelectPage={handleSelectPage}
                ariaLabel="AI 浏览器浮窗标签页"
              />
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
                targetFps={15}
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
                <span>展开标签</span>
              </button>
              <div className="aib-pip-actions">
                <button
                  type="button"
                  className="aib-pip-btn"
                  disabled={busyAction}
                  onClick={handleToggleOwnership}
                >
                  {isWorking || isHandoff ? <Hand size={12} /> : <Play size={12} />}
                  <span>{isWorking || isHandoff ? "接管" : "交还 AI"}</span>
                </button>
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
