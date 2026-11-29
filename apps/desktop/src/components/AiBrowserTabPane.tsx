import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Activity,
  ArrowLeft,
  ArrowRight,
  Camera,
  Check,
  Columns2,
  Copy,
  ExternalLink,
  Gauge,
  Globe,
  Hand,
  LayoutGrid,
  MoreHorizontal,
  Play,
  Plus,
  RefreshCw,
  RotateCw,
  Shield,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import type {
  BrowserNetworkBodyResult,
  BrowserNetworkEntry,
  BrowserSpaceSummary,
  PortalInputAction,
  PortalItem,
} from "@herdr-pocket/protocol";
import { copyToClipboard } from "../lib/bridge";
import { createUserBrowserSpace } from "../lib/browserSpaces";
import { useLocalHostDeviceId } from "../lib/fonts";
import { native } from "../lib/native";
import {
  computeContainedRect,
  portalStore,
  subscribeHostPortals,
  subscribePortalFrames,
} from "../lib/portalClient";
import { ensureDirectLinkNow, rpcCall } from "../lib/relay";
import { liveStore } from "../lib/store";
import { openBrowserHub, openNativeBrowserSpaceTab } from "../shell/shellStore";
import { CookieImportButton } from "./CookieImport";
import {
  PocketBadge,
  PocketButton,
  PocketIconButton,
  PocketInput,
  PocketModal,
  useToast,
} from "./PocketUI";
import { PortalRemoteStage, type StageStreamMetrics } from "./PortalRemoteStage";
import "../styles/ai-browser.css";

type NetFilterTab = "all" | "xhr" | "doc";
type NetDetailTab = "body" | "headers";

function formatBytes(n?: number): string {
  if (!n || n <= 0) return "-";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function shortNetPath(rawUrl: string): { path: string; host: string } {
  try {
    const u = new URL(rawUrl);
    return {
      path: `${u.pathname}${u.search}` || "/",
      host: u.host,
    };
  } catch {
    return { path: rawUrl, host: "" };
  }
}

function prettyBody(body: BrowserNetworkBodyResult): string {
  if (body.json !== undefined) {
    try {
      return JSON.stringify(body.json, null, 2);
    } catch {
      // fall through to raw body
    }
  }
  const raw = body.body || "";
  const trimmed = raw.trim();
  if ((trimmed.startsWith("{") || trimmed.startsWith("[")) && trimmed.length < 400_000) {
    try {
      return JSON.stringify(JSON.parse(trimmed), null, 2);
    } catch {
      // not JSON
    }
  }
  return body.base64Encoded ? `[Base64 · ${raw.length} chars]\n${raw.slice(0, 600)}` : raw || "(响应体为空)";
}

export function AiBrowserTabPane({
  hostId,
  spaceId,
  portalId,
  title,
  onSplitBeside,
  onClosedSpace,
}: {
  hostId: string;
  spaceId: string;
  portalId?: string;
  title: string;
  onSplitBeside?: () => void;
  onClosedSpace?: () => void;
}) {
  const toast = useToast();
  const localHostId = useLocalHostDeviceId();
  const resolvedPortalId = portalId || `ptl-aib-${spaceId}`;
  // Subscribe only to lightweight metadata — never to `framesById`, so high-FPS frames cause zero React re-renders.
  const portalItem = portalStore.use((s) => s.itemsById[resolvedPortalId]);
  const isDirectLink = liveStore.use((s) => Boolean(s.direct[hostId]));
  const directLinkKind = liveStore.use((s) => s.directMeta[hostId]?.linkKind ?? null);
  const isLocalHost = Boolean((localHostId && hostId === localHostId) || directLinkKind === "local");
  const isRemoteHost = Boolean(localHostId && hostId !== localHostId && directLinkKind !== "local");
  const viewportBackoffUntilRef = useRef(0);

  // Immediately establish local loopback direct link so local AI Chromium streams at full 45fps without relay bottleneck.
  useEffect(() => {
    if (isLocalHost && !isDirectLink) {
      ensureDirectLinkNow(hostId);
    }
  }, [hostId, isDirectLink, isLocalHost]);

  const [space, setSpace] = useState<BrowserSpaceSummary | null>(null);
  const [urlDraft, setUrlDraft] = useState("");
  const [urlFocused, setUrlFocused] = useState(false);
  const [busyOp, setBusyOp] = useState<string | null>(null);
  const [showStreamStats, setShowStreamStats] = useState(false);
  const [streamMetrics, setStreamMetrics] = useState<StageStreamMetrics>({ fps: 0, kbps: 0 });
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [morePos, setMorePos] = useState<{ left: number; top: number } | null>(null);
  const [finishConfirmOpen, setFinishConfirmOpen] = useState(false);

  // Network Inspector state
  const [netOpen, setNetOpen] = useState(false);
  const [netTab, setNetTab] = useState<NetFilterTab>("all");
  const [netSearch, setNetSearch] = useState("");
  const [netEntries, setNetEntries] = useState<BrowserNetworkEntry[]>([]);
  const [netTotal, setNetTotal] = useState(0);
  const [netLoading, setNetLoading] = useState(false);
  const [selectedReqId, setSelectedReqId] = useState<string | null>(null);
  const [netDetailTab, setNetDetailTab] = useState<NetDetailTab>("body");
  const [selectedBody, setSelectedBody] = useState<BrowserNetworkBodyResult | null>(null);
  const [bodyLoading, setBodyLoading] = useState(false);

  // Stage size measurement for accurate ghost cursor mapping & viewport syncing
  const stageWrapRef = useRef<HTMLDivElement | null>(null);
  const moreBtnRef = useRef<HTMLButtonElement | null>(null);
  const moreMenuRef = useRef<HTMLDivElement | null>(null);
  const [stageBox, setStageBox] = useState({ width: 960, height: 540 });
  const lastViewportRef = useRef<{ width: number; height: number; dpr: number } | null>(null);
  const [nowTick, setNowTick] = useState(() => Date.now());

  useEffect(() => {
    const el = stageWrapRef.current;
    if (!el) return;
    const measure = () => {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        setStageBox({ width: r.width, height: r.height });
      }
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Dismiss "⋯" popover on outside click, Escape, window resize, or global popover-close signal
  useEffect(() => {
    if (!morePos) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (moreMenuRef.current?.contains(target) || moreBtnRef.current?.contains(target)) return;
      setMorePos(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMorePos(null);
    };
    const onCloseAll = () => setMorePos(null);
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKey);
    window.addEventListener("resize", onCloseAll);
    window.addEventListener("pocket:close-popovers", onCloseAll);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", onCloseAll);
      window.removeEventListener("pocket:close-popovers", onCloseAll);
    };
  }, [morePos]);

  const refreshStatus = useCallback(async () => {
    try {
      const st = await rpcCall(hostId, "browser.status", {}, 8_000);
      const found = st.spaces.find((sp) => sp.id === spaceId) ?? null;
      setSpace(found);
      if (found) {
        const activePg = found.pages.find((p) => p.active) ?? found.pages[0];
        if (activePg?.url && !urlFocused) setUrlDraft(activePg.url);
      }
    } catch {
      // ignore transient errors while reconnecting
    }
  }, [hostId, spaceId, urlFocused]);

  // Keep host portals & browser status fresh (slow fallback poll; live portal events push updates immediately).
  useEffect(() => {
    const stopHost = subscribeHostPortals(hostId);
    void refreshStatus();
    const timer = setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      void refreshStatus();
    }, 15_000);
    return () => {
      stopHost();
      clearInterval(timer);
    };
  }, [hostId, refreshStatus]);

  // Trigger fast status refresh whenever portal metadata changes (activePage, ownership, url)
  useEffect(() => {
    if (!portalItem) return;
    void refreshStatus();
  }, [
    portalItem?.aiBrowserPageLabel,
    portalItem?.aiBrowserOwnership,
    portalItem?.url,
    refreshStatus,
  ]);

  const hasLiveSession = Boolean(space?.pages.length || portalItem);
  const hasLiveSessionRef = useRef(hasLiveSession);
  hasLiveSessionRef.current = hasLiveSession;

  // Subscribe live CDP frames — never depends on stageBox.width to avoid re-subscribe churn during split drags.
  // Local loopback uses 45fps for near-native smoothness; remote P2P uses 24fps; remote relay caps at 10fps.
  useEffect(() => {
    if (!portalItem && !space?.pages.length) return;
    const opts = isLocalHost
      ? { fps: 45, maxWidth: 1440, quality: 75, showCursor: true }
      : isDirectLink
        ? { fps: 24, maxWidth: 1600, quality: 68, showCursor: true }
        : { fps: 10, maxWidth: 1280, quality: 55, showCursor: true };
    return subscribePortalFrames(hostId, resolvedPortalId, opts);
  }, [hostId, isDirectLink, isLocalHost, portalItem?.id, resolvedPortalId, space?.pages.length]);

  const syncViewportToHost = useCallback(
    (vp: { width: number; height: number; dpr: number }) => {
      const clamped = isDirectLink || isLocalHost
        ? { width: Math.min(1600, vp.width), height: Math.min(1100, vp.height), dpr: Math.min(1.5, vp.dpr || 1) }
        : { width: Math.min(1280, vp.width), height: Math.min(900, vp.height), dpr: 1 };
      lastViewportRef.current = clamped;
      if (!hasLiveSessionRef.current) return;
      if (Date.now() < viewportBackoffUntilRef.current) return;
      void rpcCall(
        hostId,
        "portal.input",
        {
          portalId: resolvedPortalId,
          input: { type: "viewport", width: clamped.width, height: clamped.height, dpr: clamped.dpr },
        },
        4_000,
      ).catch(() => {
        // Back off for 30s if an older hostd or congested relay rejects/times out viewport sync.
        viewportBackoffUntilRef.current = Date.now() + 30_000;
      });
    },
    [hostId, isDirectLink, isLocalHost, resolvedPortalId],
  );

  // Sync stage viewport once a brand-new space becomes live so headless Chromium matches pane aspect ratio immediately.
  useEffect(() => {
    if (!hasLiveSession || !lastViewportRef.current) return;
    if (Date.now() < viewportBackoffUntilRef.current) return;
    const vp = lastViewportRef.current;
    void rpcCall(
      hostId,
      "portal.input",
      {
        portalId: resolvedPortalId,
        input: { type: "viewport", width: vp.width, height: vp.height, dpr: vp.dpr },
      },
      4_000,
    ).catch(() => {
      viewportBackoffUntilRef.current = Date.now() + 30_000;
    });
  }, [hasLiveSession, hostId, portalItem?.id, resolvedPortalId]);

  // Sync address bar with live URL
  const activePage = useMemo(() => {
    if (!space?.pages.length) return null;
    return space.pages.find((p) => p.active) ?? space.pages[0] ?? null;
  }, [space]);

  const currentUrl = portalItem?.url || activePage?.url || "";
  const currentUrlHost = useMemo(() => {
    if (!currentUrl || currentUrl === "about:blank") return undefined;
    try {
      const u = new URL(currentUrl);
      return u.protocol === "http:" || u.protocol === "https:" ? u.hostname : undefined;
    } catch {
      return undefined;
    }
  }, [currentUrl]);
  useEffect(() => {
    if (!urlFocused && currentUrl && currentUrl !== "about:blank") {
      setUrlDraft(currentUrl);
    }
  }, [currentUrl, urlFocused]);

  // Ghost cursor fade timer
  const activeCursor = portalItem?.aiBrowserCursor ?? space?.cursor;
  useEffect(() => {
    if (!activeCursor) return;
    setNowTick(Date.now());
    const t = setTimeout(() => setNowTick(Date.now()), 6500);
    return () => clearTimeout(t);
  }, [activeCursor?.at]);

  // Network Inspector polling when drawer is open
  const fetchNetworkList = useCallback(async () => {
    if (!space?.pages.length && !portalItem) return;
    setNetLoading(true);
    try {
      const resourceTypes =
        netTab === "xhr" ? ["XHR", "Fetch"] : netTab === "doc" ? ["Document"] : undefined;
      const res = await rpcCall(
        hostId,
        "browser.net",
        {
          spaceId,
          page: activePage?.label,
          action: "list",
          ...(netSearch.trim() ? { filter: netSearch.trim() } : {}),
          ...(resourceTypes ? { resourceTypes } : {}),
          limit: 160,
        },
        8_000,
      );
      setNetEntries(res.requests ?? []);
      setNetTotal(res.total ?? (res.requests?.length ?? 0));
    } catch {
      // ignore if page is navigating
    } finally {
      setNetLoading(false);
    }
  }, [activePage?.label, hostId, netSearch, netTab, portalItem, space?.pages.length, spaceId]);

  useEffect(() => {
    if (!netOpen) return;
    void fetchNetworkList();
    const timer = setInterval(() => void fetchNetworkList(), 1_600);
    return () => clearInterval(timer);
  }, [fetchNetworkList, netOpen]);

  // Load selected response body lazily
  const selectRequest = useCallback(
    async (entry: BrowserNetworkEntry) => {
      setSelectedReqId(entry.requestId);
      setSelectedBody(null);
      setBodyLoading(true);
      try {
        const res = await rpcCall(
          hostId,
          "browser.net",
          {
            spaceId,
            page: activePage?.label,
            action: "body",
            requestId: entry.requestId,
          },
          10_000,
        );
        setSelectedBody(res.body ?? null);
      } catch (err) {
        setSelectedBody({
          requestId: entry.requestId,
          url: entry.url,
          status: entry.status,
          mimeType: entry.mimeType,
          base64Encoded: false,
          body: `无法读取响应体：${(err as Error)?.message || "响应体未缓存或已被清理"}`,
        });
      } finally {
        setBodyLoading(false);
      }
    },
    [activePage?.label, hostId, spaceId],
  );

  const runAct = useCallback(
    async (
      opLabel: string,
      params: Parameters<typeof rpcCall<"browser.act">>[2],
      successMsg?: string,
    ) => {
      setBusyOp(opLabel);
      try {
        const res = await rpcCall(hostId, "browser.act", { spaceId, actor: "user", ...params }, 30_000);
        if (res?.ok && successMsg) {
          toast(successMsg);
        } else if (res && !res.ok) {
          toast(res.note || "浏览器操作未成功", true);
        }
        await refreshStatus();
        return res;
      } catch (err) {
        toast((err as Error)?.message || "浏览器操作失败", true);
        return null;
      } finally {
        setBusyOp(null);
      }
    },
    [hostId, refreshStatus, spaceId, toast],
  );

  const handleNavigateSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    let target = urlDraft.trim();
    if (!target) return;
    if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(target)) {
      target =
        target.includes(".") && !target.includes(" ")
          ? `https://${target}`
          : `https://www.bing.com/search?q=${encodeURIComponent(target)}`;
    }
    setUrlFocused(false);
    const hasPages = Boolean(space?.pages.length);
    await runAct("navigate", {
      op: hasPages ? "navigate" : "open",
      url: target,
      page: activePage?.label ?? "p1",
    });
  };

  const handleSendInput = useCallback(
    async (input: PortalInputAction) => {
      try {
        await rpcCall(hostId, "portal.input", { portalId: resolvedPortalId, input }, 6_000);
      } catch {
        // ignore transient pointer errors
      }
    },
    [hostId, resolvedPortalId],
  );

  const ownership = portalItem?.aiBrowserOwnership ?? space?.ownership ?? "user";
  const isAiAssociated = Boolean(
    space?.kind === "ai" ||
      space?.ownerAgentId ||
      space?.handoffReason ||
      ownership === "agentWorking" ||
      ownership === "agentHandoff",
  );
  const statusText =
    portalItem?.aiBrowserStatusText ??
    space?.statusText ??
    (ownership === "agentHandoff"
      ? space?.handoffReason || "AI 需要你协助完成后再继续"
      : ownership === "agentWorking"
        ? "AI 正在操控页面"
        : isAiAssociated
          ? "你已接管，完成后可交还 AI"
          : "自由浏览");
  const networkCount = portalItem?.aiBrowserNetworkCount ?? space?.networkCount ?? netTotal;

  const syntheticItem: PortalItem = useMemo(
    () =>
      portalItem ?? {
        id: resolvedPortalId,
        hostId,
        kind: "browser",
        title: space?.name || title || "浏览器空间",
        url: currentUrl || "about:blank",
        canInteract: true,
        width: Math.max(320, Math.round(stageBox.width)),
        height: Math.max(240, Math.round(stageBox.height)),
        createdAt: space?.createdAt ?? Date.now(),
        updatedAt: space?.updatedAt ?? Date.now(),
        aiBrowserSpaceId: spaceId,
        aiBrowserPageLabel: activePage?.label ?? "p1",
        aiBrowserOwnership: ownership,
      },
    [
      activePage?.label,
      currentUrl,
      hostId,
      ownership,
      portalItem,
      resolvedPortalId,
      space,
      spaceId,
      stageBox.height,
      stageBox.width,
      title,
    ],
  );

  const showGhostCursor = Boolean(
    activeCursor &&
      ownership === "agentWorking" &&
      nowTick - activeCursor.at < 6_500 &&
      hasLiveSession,
  );

  const ghostOverlayGeometry = useMemo(() => {
    if (!showGhostCursor || !activeCursor) return null;
    const imgW = syntheticItem.width ?? 1280;
    const imgH = syntheticItem.height ?? 820;
    const { drawLeft, drawTop, drawW, drawH } = computeContainedRect(
      stageBox.width,
      stageBox.height,
      imgW,
      imgH,
    );
    const z = Math.max(1, zoom);
    const destX = stageBox.width / 2 + pan.x + (drawLeft - stageBox.width / 2) * z;
    const destY = stageBox.height / 2 + pan.y + (drawTop - stageBox.height / 2) * z;
    const destW = drawW * z;
    const destH = drawH * z;
    const vw = Math.max(1, activeCursor.viewportW || imgW);
    const vh = Math.max(1, activeCursor.viewportH || imgH);
    const nx = Math.min(1, Math.max(0, activeCursor.x / vw));
    const ny = Math.min(1, Math.max(0, activeCursor.y / vh));
    return {
      x: destX + nx * destW,
      y: destY + ny * destH,
      box: activeCursor.box
        ? {
            left: destX + (activeCursor.box.x / vw) * destW,
            top: destY + (activeCursor.box.y / vh) * destH,
            width: Math.max(8, (activeCursor.box.width / vw) * destW),
            height: Math.max(8, (activeCursor.box.height / vh) * destH),
          }
        : null,
      label: activeCursor.label,
    };
  }, [
    activeCursor,
    pan.x,
    pan.y,
    showGhostCursor,
    stageBox.height,
    stageBox.width,
    syntheticItem.height,
    syntheticItem.width,
    zoom,
  ]);

  const selectedEntry = useMemo(
    () => netEntries.find((e) => e.requestId === selectedReqId) ?? null,
    [netEntries, selectedReqId],
  );

  const profileLabel = space?.profileLabel || "Pocket 持久";
  const isEphemeralProfile = Boolean(
    space?.profileId?.startsWith("ephemeral") || profileLabel.includes("临时") || profileLabel.includes("无痕"),
  );
  const pages = space?.pages ?? [];
  const showMultiTabs = pages.length >= 2;

  const toggleMoreMenu = () => {
    if (morePos) {
      setMorePos(null);
      return;
    }
    const btn = moreBtnRef.current;
    if (!btn) return;
    const r = btn.getBoundingClientRect();
    const menuW = 224;
    const left = Math.max(10, Math.min(window.innerWidth - menuW - 10, r.right - menuW));
    const top = Math.min(window.innerHeight - 300, r.bottom + 6);
    setMorePos({ left, top });
  };

  return (
    <div className="aib-root" data-testid="ai-browser-tab-pane">
      {/* Row 1 (38px): Clean Ego-style single primary toolbar */}
      <div className="aib-bar">
        <div className="aib-nav-group">
          <PocketIconButton
            size="sm"
            className="aib-icon-btn"
            tooltip="浏览器空间总览"
            aria-label="空间总览"
            onClick={() => openBrowserHub()}
          >
            <LayoutGrid size={14} />
          </PocketIconButton>
          <PocketIconButton
            size="sm"
            className="aib-icon-btn"
            tooltip="后退"
            aria-label="后退"
            disabled={busyOp !== null || !hasLiveSession}
            onClick={() => void runAct("back", { op: "back", page: activePage?.label })}
          >
            <ArrowLeft size={14} />
          </PocketIconButton>
          <PocketIconButton
            size="sm"
            className="aib-icon-btn"
            tooltip="前进"
            aria-label="前进"
            disabled={busyOp !== null || !hasLiveSession}
            onClick={() => void runAct("forward", { op: "forward", page: activePage?.label })}
          >
            <ArrowRight size={14} />
          </PocketIconButton>
          <PocketIconButton
            size="sm"
            className="aib-icon-btn"
            tooltip="刷新页面"
            aria-label="刷新页面"
            disabled={busyOp !== null || !hasLiveSession}
            onClick={() => void runAct("reload", { op: "reload", page: activePage?.label })}
          >
            <RotateCw size={13.5} className={busyOp === "reload" ? "pk-spin" : undefined} />
          </PocketIconButton>
        </div>

        <form className="aib-url-form" onSubmit={(e) => void handleNavigateSubmit(e)}>
          <span
            className={`aib-url-status-dot ${
              ownership === "agentHandoff"
                ? "is-handoff"
                : ownership === "agentWorking"
                  ? "is-working"
                  : "is-user"
            }`}
            title={statusText}
            aria-label={statusText}
          />
          <PocketInput
            mono
            className={`aib-url-input has-engine${showStreamStats && streamMetrics.fps > 0 ? " has-fps" : ""}`}
            value={urlDraft}
            placeholder="输入网址或搜索词并按 Enter"
            aria-label="AI 浏览器地址栏"
            onFocus={() => setUrlFocused(true)}
            onBlur={() => setUrlFocused(false)}
            onChange={(e) => setUrlDraft(e.target.value)}
          />
          <div className="aib-url-trail">
            {isEphemeralProfile ? (
              <span className="aib-ephemeral-pill mono" title="独立临时无痕上下文（关闭即清理）">
                <Shield size={11} />
                <span className="aib-ephemeral-text">临时隔离</span>
              </span>
            ) : isRemoteHost ? (
              <span
                className="aib-engine-pill is-remote mono"
                title={isDirectLink ? "跨机 P2P 直连串流" : "跨机中继限流串流，切走自动停流"}
              >
                远程流 · {isDirectLink ? "24fps" : "10fps"}
              </span>
            ) : (
              <span className="aib-engine-pill is-ai" title="独立持久化 Chromium · 支持 AI 操控与网络抓包">
                AI 引擎
              </span>
            )}
            {showStreamStats && streamMetrics.fps > 0 ? (
              <span className="aib-fps-pill mono" title={`画面传输速率：${streamMetrics.fps} fps · ${streamMetrics.kbps} KB/s`}>
                {streamMetrics.fps} fps
              </span>
            ) : null}
          </div>
        </form>

        <div className="aib-end-group">
          {hasLiveSession && ownership === "agentWorking" ? (
            <PocketButton
              size="sm"
              variant="soft"
              className="aib-ctrl-btn"
              title="暂停 AI 并由你直接操作页面"
              disabled={busyOp !== null}
              onClick={() => void runAct("takeover", { op: "takeover" }, "已切换为你接管")}
            >
              <Hand size={13} />
              <span className="aib-ctrl-label">接管</span>
            </PocketButton>
          ) : hasLiveSession && ownership === "user" && isAiAssociated ? (
            <PocketButton
              size="sm"
              variant="primary"
              className="aib-ctrl-btn"
              title="交还控制权给 AI 继续执行"
              disabled={busyOp !== null}
              onClick={() => void runAct("resume", { op: "resume" }, "已交还 AI 继续执行")}
            >
              <Play size={13} />
              <span className="aib-ctrl-label">交还 AI</span>
            </PocketButton>
          ) : null}

          {isLocalHost && native.cookieImportSupported() ? (
            <CookieImportButton
              compact
              currentHost={currentUrlHost}
              cdpTarget={{
                hostId,
                spaceId,
                onImported: () => {
                  void refreshStatus();
                },
              }}
            />
          ) : null}

          {onSplitBeside ? (
            <PocketIconButton
              size="sm"
              className="aib-icon-btn"
              tooltip="与 Agent 左右分屏对照"
              aria-label="与 Agent 左右分屏对照"
              onClick={onSplitBeside}
            >
              <Columns2 size={14} />
            </PocketIconButton>
          ) : null}

          <button
            ref={moreBtnRef}
            type="button"
            className={`pk-icon-btn sm aib-icon-btn${morePos ? " active" : ""}`}
            aria-label="更多浏览器操作"
            aria-haspopup="menu"
            aria-expanded={morePos !== null}
            title="更多操作"
            onClick={toggleMoreMenu}
          >
            <MoreHorizontal size={15} />
          </button>
        </div>
      </div>

      {/* Row 2 (28px, conditional): Sub-tabs strip — ONLY shown when space has >= 2 pages */}
      {showMultiTabs ? (
        <div className="aib-subtabs-row" data-testid="ai-browser-subtabs">
          <div className="aib-subtabs-list" role="tablist" aria-label="浏览器空间子标签页">
            {pages.map((pg) => (
              <div
                key={pg.label}
                role="tab"
                tabIndex={0}
                aria-selected={Boolean(pg.active)}
                className={`aib-subtab${pg.active ? " is-active" : ""}`}
                title={`${pg.title || pg.url || "新标签页"} (${pg.label})`}
                onClick={() => {
                  if (!pg.active) {
                    void runAct("switch", { op: "tabs", tabAction: "switch", page: pg.label });
                  }
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    if (!pg.active) {
                      void runAct("switch", { op: "tabs", tabAction: "switch", page: pg.label });
                    }
                  }
                }}
              >
                <span className="aib-subtab-title">{pg.title || pg.url || "新标签页"}</span>
                <button
                  type="button"
                  className="aib-subtab-x"
                  aria-label={`关闭页面 ${pg.title || pg.label}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    void runAct("closeTab", { op: "tabs", tabAction: "close", page: pg.label });
                  }}
                >
                  <X size={11} />
                </button>
              </div>
            ))}
          </div>
          <PocketIconButton
            size="sm"
            className="aib-subtab-add"
            tooltip="新建标签页"
            aria-label="新建标签页"
            disabled={busyOp !== null}
            onClick={() =>
              void runAct("newTab", {
                op: "tabs",
                tabAction: "open",
                url: "about:blank",
              })
            }
          >
            <Plus size={13} />
          </PocketIconButton>
        </div>
      ) : null}

      {/* Row 3 (conditional): Actionable handoff alert — ONLY shown when AI explicitly asks human to step in */}
      {ownership === "agentHandoff" ? (
        <div className="aib-handoff-banner inline-alert" role="status" data-testid="ai-browser-handoff-banner">
          <div className="aib-handoff-copy">
            <span className="aib-pulse-dot is-handoff" aria-hidden />
            <span className="aib-handoff-text truncate" title={space?.handoffReason || statusText}>
              AI 需要你协助：{space?.handoffReason || statusText}
            </span>
          </div>
          <PocketButton
            size="sm"
            variant="primary"
            disabled={busyOp !== null}
            onClick={() => void runAct("takeover", { op: "takeover" }, "已接管，完成后点击「交还 AI」")}
          >
            <Hand size={12} />
            <span>开始处理</span>
          </PocketButton>
        </div>
      ) : null}

      {/* Main Stage + Optional Network Inspector */}
      <div className="aib-body">
        <div className="aib-stage-wrap" ref={stageWrapRef}>
          {hasLiveSession ? (
            <>
              <PortalRemoteStage
                item={syntheticItem}
                controlMode="pointer"
                showRemoteCursor
                zoom={zoom}
                pan={pan}
                onPanChange={setPan}
                onZoomChange={setZoom}
                latchedMods={[]}
                onConsumeLatchedMods={() => {}}
                onSendInput={handleSendInput}
                onViewportChange={syncViewportToHost}
                onMetricsChange={showStreamStats ? setStreamMetrics : undefined}
                placeholder={
                  <div className="aib-empty">
                    <div className="aib-empty-card">
                      <div className="aib-empty-head">
                        <span className="aib-empty-icon">
                          <Sparkles size={18} />
                        </span>
                        <div>
                          <div style={{ fontWeight: 700, fontSize: "calc(13.5px * var(--ts, 1))" }}>
                            正在连接浏览器画面…
                          </div>
                          <div style={{ fontSize: "calc(12px * var(--ts, 1))", color: "var(--muted)", marginTop: 2 }}>
                            支持直接点击、滚轮、中文输入法与 AI 接管协作。
                          </div>
                        </div>
                      </div>
                    </div>
                  </div>
                }
              />
              {ghostOverlayGeometry ? (
                <div className="aib-ghost-layer" aria-hidden>
                  {ghostOverlayGeometry.box ? (
                    <div
                      className="aib-ghost-box"
                      style={{
                        left: ghostOverlayGeometry.box.left,
                        top: ghostOverlayGeometry.box.top,
                        width: ghostOverlayGeometry.box.width,
                        height: ghostOverlayGeometry.box.height,
                      }}
                    />
                  ) : null}
                  <div
                    className="aib-ghost-pointer"
                    style={{
                      left: ghostOverlayGeometry.x,
                      top: ghostOverlayGeometry.y,
                    }}
                  >
                    <svg width="20" height="22" viewBox="0 0 20 22" fill="none">
                      <path
                        d="M2.5 1.8L17.4 10.6L10.3 12.1L7.3 19.2L2.5 1.8Z"
                        fill="var(--primary)"
                        stroke="#FFFFFF"
                        strokeWidth="1.6"
                        strokeLinejoin="round"
                      />
                    </svg>
                    {ghostOverlayGeometry.label ? (
                      <span className="aib-ghost-pill">{ghostOverlayGeometry.label}</span>
                    ) : null}
                  </div>
                </div>
              ) : null}
            </>
          ) : (
            <div className="aib-empty">
              <div className="aib-empty-card">
                <div className="aib-empty-head">
                  <span className="aib-empty-icon">
                    <Globe size={18} />
                  </span>
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontWeight: 700, fontSize: "calc(14px * var(--ts, 1))" }}>
                      浏览器空间已就绪
                    </div>
                    <div style={{ fontSize: "calc(12px * var(--ts, 1))", color: "var(--muted)", marginTop: 2 }}>
                      在上方输入网址开始浏览，或让 AI 接管执行自动化任务。
                    </div>
                  </div>
                </div>
                <div className="aib-empty-presets">
                  {[
                    { label: "B 站", url: "https://www.bilibili.com" },
                    { label: "GitHub", url: "https://github.com" },
                    { label: "Example", url: "https://example.com" },
                  ].map((p) => (
                    <PocketButton
                      key={p.url}
                      size="sm"
                      variant="soft"
                      disabled={busyOp !== null}
                      onClick={() =>
                        void runAct("open", { op: "open", url: p.url, page: "p1", label: `打开 ${p.label}` })
                      }
                    >
                      <Globe size={12} />
                      <span>{p.label}</span>
                    </PocketButton>
                  ))}
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Collapsible Network Inspector Drawer */}
        {netOpen ? (
          <div className="aib-net-drawer" data-testid="ai-browser-net-drawer">
            <div className="aib-net-head">
              <div className="aib-net-filters">
                <div className="segmented" role="tablist" aria-label="抓包过滤类型">
                  {(
                    [
                      { id: "all", label: "全部" },
                      { id: "xhr", label: "Fetch/XHR" },
                      { id: "doc", label: "文档" },
                    ] as const
                  ).map((t) => (
                    <button
                      key={t.id}
                      type="button"
                      role="tab"
                      aria-selected={netTab === t.id}
                      className={netTab === t.id ? "active" : undefined}
                      onClick={() => setNetTab(t.id)}
                    >
                      {t.label}
                    </button>
                  ))}
                </div>
                <PocketInput
                  mono
                  className="aib-net-search"
                  value={netSearch}
                  placeholder="按 URL / 接口路径筛选…"
                  aria-label="按 URL 筛选网络请求"
                  onChange={(e) => setNetSearch(e.target.value)}
                />
                <PocketBadge tone="neutral">
                  <span className="mono">{netEntries.length} / {netTotal}</span>
                </PocketBadge>
              </div>
              <div className="aib-net-actions">
                <PocketIconButton
                  size="sm"
                  tooltip="刷新抓包列表"
                  aria-label="刷新抓包列表"
                  disabled={netLoading}
                  onClick={() => void fetchNetworkList()}
                >
                  <RefreshCw size={13} className={netLoading ? "pk-spin" : undefined} />
                </PocketIconButton>
                <PocketIconButton
                  size="sm"
                  tooltip="清空抓包"
                  aria-label="清空抓包"
                  onClick={async () => {
                    try {
                      await rpcCall(hostId, "browser.net", {
                        spaceId,
                        page: activePage?.label,
                        action: "clear",
                      });
                      setNetEntries([]);
                      setNetTotal(0);
                      setSelectedReqId(null);
                      setSelectedBody(null);
                    } catch (err) {
                      toast((err as Error)?.message || "清空失败", true);
                    }
                  }}
                >
                  <Trash2 size={13} />
                </PocketIconButton>
                <PocketIconButton size="sm" tooltip="收起网络抓包" aria-label="收起网络抓包" onClick={() => setNetOpen(false)}>
                  <X size={13} />
                </PocketIconButton>
              </div>
            </div>

            <div className="aib-net-body">
              <div className="aib-net-list">
                {netEntries.length === 0 ? (
                  <div className="aib-net-empty">
                    {netLoading ? "正在读取抓包记录…" : "暂无匹配的 HTTP 请求（打开或操作网页后将自动记录）"}
                  </div>
                ) : (
                  netEntries.map((entry) => {
                    const { path, host } = shortNetPath(entry.url);
                    const statusTone =
                      entry.failed || (entry.status !== undefined && entry.status >= 400)
                        ? "is-err"
                        : entry.status !== undefined && entry.status >= 200 && entry.status < 300
                          ? "is-ok"
                          : "is-mid";
                    return (
                      <button
                        key={entry.requestId}
                        type="button"
                        className={`aib-net-row${selectedReqId === entry.requestId ? " is-selected" : ""}`}
                        onClick={() => void selectRequest(entry)}
                      >
                        <span className="aib-net-method mono">{entry.method}</span>
                        <span className={`aib-net-status mono ${statusTone}`}>
                          {entry.failed ? "ERR" : entry.status ?? "…"}
                        </span>
                        <span className="truncate mono" title={entry.url}>
                          {path}
                          {host ? <span style={{ color: "var(--faint)", marginLeft: 6 }}>{host}</span> : null}
                        </span>
                        <span className="mono" style={{ color: "var(--muted)", textAlign: "right" }}>
                          {entry.durationMs !== undefined ? `${entry.durationMs}ms` : "-"}
                        </span>
                        <span className="mono" style={{ color: "var(--faint)", textAlign: "right" }}>
                          {formatBytes(entry.encodedDataLength)}
                        </span>
                      </button>
                    );
                  })
                )}
              </div>

              <div className="aib-net-detail">
                {selectedEntry ? (
                  <>
                    <div className="aib-net-detail-head">
                      <div className="segmented" role="tablist" aria-label="请求详情视图">
                        <button
                          type="button"
                          role="tab"
                          aria-selected={netDetailTab === "body"}
                          className={netDetailTab === "body" ? "active" : undefined}
                          onClick={() => setNetDetailTab("body")}
                        >
                          响应体
                        </button>
                        <button
                          type="button"
                          role="tab"
                          aria-selected={netDetailTab === "headers"}
                          className={netDetailTab === "headers" ? "active" : undefined}
                          onClick={() => setNetDetailTab("headers")}
                        >
                          Headers
                        </button>
                      </div>
                      <PocketButton
                        size="sm"
                        variant="ghost"
                        onClick={() => {
                          const text =
                            netDetailTab === "body"
                              ? selectedBody
                                ? prettyBody(selectedBody)
                                : ""
                              : JSON.stringify(
                                  {
                                    url: selectedEntry.url,
                                    method: selectedEntry.method,
                                    status: selectedEntry.status,
                                    requestHeaders: selectedEntry.requestHeaders ?? {},
                                    responseHeaders: selectedEntry.responseHeaders ?? {},
                                  },
                                  null,
                                  2,
                                );
                          void copyToClipboard(text);
                          toast("已复制到剪贴板");
                        }}
                      >
                        <Copy size={12} />
                        <span>复制</span>
                      </PocketButton>
                    </div>
                    <div className="aib-net-detail-url mono">
                      <strong>{selectedEntry.method}</strong> {selectedEntry.url}
                    </div>
                    {netDetailTab === "body" ? (
                      <pre className="aib-net-code mono">
                        {bodyLoading
                          ? "正在读取响应体…"
                          : selectedBody
                            ? prettyBody(selectedBody)
                            : "点击左侧任意请求查看响应体 JSON/文本"}
                      </pre>
                    ) : (
                      <pre className="aib-net-code mono">
                        {JSON.stringify(
                          {
                            status: selectedEntry.status,
                            statusText: selectedEntry.statusText,
                            resourceType: selectedEntry.resourceType,
                            mimeType: selectedEntry.mimeType,
                            durationMs: selectedEntry.durationMs,
                            fromCache: selectedEntry.fromCache,
                            requestHeaders: selectedEntry.requestHeaders ?? {},
                            responseHeaders: selectedEntry.responseHeaders ?? {},
                            ...(selectedEntry.postData ? { postData: selectedEntry.postData } : {}),
                          },
                          null,
                          2,
                        )}
                      </pre>
                    )}
                  </>
                ) : (
                  <div className="aib-net-empty">点击左侧任意请求查看响应体 JSON 与请求头</div>
                )}
              </div>
            </div>
          </div>
        ) : null}
      </div>

      {/* Semantic "⋯ 更多" popover menu */}
      {morePos && typeof document !== "undefined"
        ? createPortal(
            <div
              ref={moreMenuRef}
              className="aib-more-menu"
              role="menu"
              aria-label="更多浏览器操作"
              data-testid="ai-browser-more-menu"
              style={{ left: morePos.left, top: morePos.top }}
            >
              <div className="aib-menu-group-label">页面</div>
              <button
                type="button"
                role="menuitem"
                className="aib-menu-item"
                disabled={busyOp !== null}
                onClick={() => {
                  setMorePos(null);
                  void runAct("newTab", { op: "tabs", tabAction: "open", url: "about:blank" });
                }}
              >
                <span className="aib-menu-icon is-page">
                  <Plus size={13} />
                </span>
                <span className="aib-menu-label">新建标签页</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className="aib-menu-item"
                disabled={busyOp !== null || !hasLiveSession}
                onClick={async () => {
                  setMorePos(null);
                  const res = await runAct("screenshot", { op: "screenshot", page: activePage?.label });
                  if (res?.ok && res.screenshotPath) {
                    toast(`截图已保存：${res.screenshotPath}`);
                  }
                }}
              >
                <span className="aib-menu-icon is-page">
                  <Camera size={13} />
                </span>
                <span className="aib-menu-label">保存页面截图</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className="aib-menu-item"
                disabled={!currentUrl || currentUrl === "about:blank"}
                onClick={() => {
                  setMorePos(null);
                  if (currentUrl) {
                    void copyToClipboard(currentUrl);
                    toast("已复制当前网址");
                  }
                }}
              >
                <span className="aib-menu-icon is-page">
                  <Copy size={13} />
                </span>
                <span className="aib-menu-label">复制当前网址</span>
              </button>

              <div className="aib-menu-sep" />
              <div className="aib-menu-group-label">窗口</div>
              {onSplitBeside ? (
                <button
                  type="button"
                  role="menuitem"
                  className="aib-menu-item"
                  onClick={() => {
                    setMorePos(null);
                    onSplitBeside();
                  }}
                >
                  <span className="aib-menu-icon is-window">
                    <Columns2 size={13} />
                  </span>
                  <span className="aib-menu-label">与 Agent 分屏对照</span>
                </button>
              ) : null}
              {isLocalHost && native.browserSupported() ? (
                <button
                  type="button"
                  role="menuitem"
                  className="aib-menu-item"
                  onClick={() => {
                    setMorePos(null);
                    const targetUrl = currentUrl && currentUrl !== "about:blank" ? currentUrl : "about:blank";
                    const created = createUserBrowserSpace(space?.name || title || "原生视图", targetUrl);
                    openNativeBrowserSpaceTab(created.id, targetUrl, created.name, {
                      webId: created.activeTabId,
                    });
                    toast("已在本机原生 60fps 视图中打开");
                  }}
                >
                  <span className="aib-menu-icon is-window">
                    <Globe size={13} />
                  </span>
                  <span className="aib-menu-label">切到原生 60fps 视图</span>
                </button>
              ) : null}
              <button
                type="button"
                role="menuitem"
                className="aib-menu-item"
                disabled={busyOp !== null || !hasLiveSession}
                onClick={() => {
                  setMorePos(null);
                  void runAct(
                    "popout",
                    { op: "popout", url: currentUrl || undefined },
                    "已在系统浏览器打开该链接",
                  );
                }}
              >
                <span className="aib-menu-icon is-window">
                  <ExternalLink size={13} />
                </span>
                <span className="aib-menu-label">在系统浏览器打开链接</span>
              </button>

              <div className="aib-menu-sep" />
              <div className="aib-menu-group-label">调试</div>
              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked={netOpen}
                className={`aib-menu-item${netOpen ? " is-active" : ""}`}
                onClick={() => {
                  setMorePos(null);
                  setNetOpen((v) => !v);
                }}
              >
                <span className="aib-menu-icon is-debug">
                  <Activity size={13} />
                </span>
                <span className="aib-menu-label">网络抓包</span>
                <span className="aib-menu-meta mono">{networkCount}</span>
                {netOpen ? <Check size={13} className="aib-menu-check" /> : null}
              </button>
              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked={showStreamStats}
                className={`aib-menu-item${showStreamStats ? " is-active" : ""}`}
                onClick={() => {
                  setMorePos(null);
                  setShowStreamStats((v) => !v);
                }}
              >
                <span className="aib-menu-icon is-debug">
                  <Gauge size={13} />
                </span>
                <span className="aib-menu-label">显示串流帧率</span>
                {showStreamStats ? <Check size={13} className="aib-menu-check" /> : null}
              </button>

              {hasLiveSession ? (
                <>
                  <div className="aib-menu-sep" />
                  <button
                    type="button"
                    role="menuitem"
                    className="aib-menu-item is-danger"
                    disabled={busyOp !== null}
                    onClick={() => {
                      setMorePos(null);
                      setFinishConfirmOpen(true);
                    }}
                  >
                    <span className="aib-menu-icon is-danger">
                      <Trash2 size={13} />
                    </span>
                    <span className="aib-menu-label">删除此浏览器空间</span>
                  </button>
                </>
              ) : null}
            </div>,
            document.body,
          )
        : null}

      {/* Confirmation modal for deleting the browser space */}
      <PocketModal
        open={finishConfirmOpen}
        onOpenChange={(next) => {
          if (!next && busyOp !== "finish") setFinishConfirmOpen(false);
        }}
        title="删除浏览器空间"
        width={420}
      >
        <div className="aib-confirm-body">
          确认删除「{space?.name || title || "当前浏览器空间"}」？该空间下的全部标签页与正在执行的 AI 浏览任务将被关闭。
        </div>
        <div className="aib-confirm-actions">
          <PocketButton
            variant="ghost"
            disabled={busyOp === "finish"}
            onClick={() => setFinishConfirmOpen(false)}
          >
            取消
          </PocketButton>
          <PocketButton
            variant="danger"
            disabled={busyOp === "finish"}
            onClick={async () => {
              const res = await runAct("finish", { op: "finish", keep: [] }, "已删除浏览器空间");
              setFinishConfirmOpen(false);
              if (res?.ok) onClosedSpace?.();
            }}
          >
            <Trash2 size={13} />
            <span>{busyOp === "finish" ? "正在删除…" : "确认删除"}</span>
          </PocketButton>
        </div>
      </PocketModal>
    </div>
  );
}
