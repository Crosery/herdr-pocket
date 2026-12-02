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
import { native } from "../lib/native";
import {
  formatPortalDisplayTitle,
  portalStore,
  subscribePortalFrames,
} from "../lib/portalClient";
import { rpcCall } from "../lib/relay";
import { openAiBrowserTab, shellStore, tabLeaves } from "../shell/shellStore";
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
 * Workspace-level top-right Floating AI Browser mini-window mounted inside
 * `.v3-main` (`ShellWork.tsx`). Surfaces CLI/unattributed and cross-agent
 * AI browser spaces (`agentWorking` / `agentHandoff`) regardless of active
 * tab, renders `<PortalRemoteStage>` strictly WITHOUT `onViewportChange`, and
 * yields cleanly to OS-native browser surfaces without touching `overlayStore`.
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
  const [docHidden, setDocHidden] = useState<boolean>(
    typeof document !== "undefined" ? Boolean(document.hidden) : false,
  );
  const rootRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const onVis = () => setDocHidden(Boolean(document.hidden));
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, []);

  const visibleLeaves = useMemo(() => (activeTab ? tabLeaves(activeTab) : []), [activeTab]);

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
              ...(activeTab.kind === "ai-browser"
                ? { hostId: activeTab.hostId, spaceId: activeTab.spaceId }
                : {}),
              ...(activeTab.kind === "web" ? { url: activeTab.url } : {}),
            }
          : null,
        visibleLeaves,
        dismissedById,
        openSeqById,
        overlaysOpen,
        modalOpen,
        nativeSurfaceOccluded,
      }),
    [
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

  // Measure `.v3-main` offsetParent to clamp dragged/resized coordinates
  useEffect(() => {
    if (typeof ResizeObserver === "undefined") return;
    const el = rootRef.current;
    const parent = el?.offsetParent as HTMLElement | null;
    if (!parent) return;
    const measure = () => {
      const rect = parent.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setParentDims({ w: Math.round(rect.width), h: Math.round(rect.height) });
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
    const displayTitle = formatPortalDisplayTitle(activeItem);
    openAiBrowserTab(activeItem.hostId, activeItem.aiBrowserSpaceId, displayTitle, {
      portalId: activeItem.id,
    });
  }, [activeItem]);

  const handleToggleOwnership = useCallback(async () => {
    if (!activeItem?.aiBrowserSpaceId || busyAction) return;
    const isAgentOwned =
      activeItem.aiBrowserOwnership === "agentWorking" ||
      activeItem.aiBrowserOwnership === "agentHandoff";
    const op = isAgentOwned ? "takeover" : "resume";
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
  }, [activeItem, busyAction, toast]);

  const handleSelectPage = useCallback(
    async (page: BrowserTabBadgeItem) => {
      if (!activeItem?.aiBrowserSpaceId) return;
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
    [activeItem, toast],
  );

  const handleDismiss = useCallback(() => {
    if (!activeItem) return;
    const seq = openSeqById[activeItem.id] ?? Date.now();
    setDismissedById((prev) => ({ ...prev, [activeItem.id]: seq }));
    if (activeItem.aiBrowserOwnership === "agentHandoff") {
      setDismissedHandoffAtById((prev) => ({ ...prev, [activeItem.id]: activeItem.updatedAt }));
    }
  }, [activeItem, openSeqById]);

  const startDrag = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      if ((e.target as HTMLElement)?.closest("button")) return;
      const el = rootRef.current;
      const parent = el?.offsetParent as HTMLElement | null;
      if (!el || !parent) return;
      e.preventDefault();
      const parentRect = parent.getBoundingClientRect();
      const elRect = el.getBoundingClientRect();
      const startX = e.clientX;
      const startY = e.clientY;
      const origX = elRect.left - parentRect.left;
      const origY = elRect.top - parentRect.top;
      setGesturing(true);

      const onMove = (ev: PointerEvent) => {
        const maxX = Math.max(PIP_MARGIN, parentRect.width - elRect.width - PIP_MARGIN);
        const maxY = Math.max(PIP_MARGIN, parentRect.height - elRect.height - PIP_MARGIN);
        setBox((prev) => ({
          ...prev,
          x: Math.round(clamp(origX + (ev.clientX - startX), PIP_MARGIN, maxX)),
          y: Math.round(clamp(origY + (ev.clientY - startY), PIP_MARGIN, maxY)),
        }));
      };
      const onUp = () => {
        setGesturing(false);
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    },
    [],
  );

  const startResize = useCallback(
    (edge: ResizeEdge, e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0 || collapsed) return;
      const el = rootRef.current;
      const parent = el?.offsetParent as HTMLElement | null;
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
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    },
    [collapsed],
  );

  if (!activeItem) return null;

  const isHandoff = activeItem.aiBrowserOwnership === "agentHandoff";
  const isWorking = activeItem.aiBrowserOwnership === "agentWorking";
  const statusLabel = isHandoff ? "等你接管" : isWorking ? "AI 操作中" : "已接管";
  const displayTitle = formatPortalDisplayTitle(activeItem);
  const hostLabel = formatHostLabel(activeItem.url);
  const liveFrame = framesById[activeItem.id];

  const inlineStyle: React.CSSProperties = {};
  if (!collapsed) {
    const maxW = parentDims ? Math.max(PIP_MIN_W, parentDims.w - 24) : PIP_MAX_W;
    const maxH = parentDims ? Math.max(PIP_MIN_H, parentDims.h - 20) : PIP_MAX_H;
    inlineStyle.width = Math.min(box.w, maxW);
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
      className={`aib-pip${isHandoff ? " is-handoff" : ""}${collapsed ? " is-collapsed" : ""}${
        gesturing ? " is-gesturing" : ""
      }`}
      style={inlineStyle}
      aria-label="AI 浏览器实时浮窗"
      data-testid="ai-browser-floating-pip"
    >
      <div
        className="aib-pip-head"
        onPointerDown={startDrag}
        onDoubleClick={() => setBox((prev) => ({ ...prev, x: null, y: null }))}
        title="拖动移动浮窗，双击回到右上角"
      >
        <div className="aib-pip-title-group">
          <span className={`aib-pip-status${isHandoff ? " is-handoff" : ""}`}>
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
            onClick={() => setCollapsed((v) => !v)}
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
                    onClick={() => setSelectedId(sp.id)}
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
              agentCursorActive={false}
              zoom={1}
              pan={ZERO_PAN}
              onPanChange={NOOP}
              onZoomChange={NOOP}
              latchedMods={EMPTY_MODS}
              onConsumeLatchedMods={NOOP}
              onSendInput={NOOP_INPUT}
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
                onClick={() => setCollapsed(true)}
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

          {(["n", "s", "e", "w", "ne", "nw", "se", "sw"] as const).map((edge) => (
            <div
              key={edge}
              className={`aib-pip-resize aib-pip-resize-${edge}`}
              onPointerDown={(ev) => startResize(edge, ev)}
            />
          ))}
        </>
      ) : null}
    </aside>
  );
}
