import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Columns2, Moon, Pin, PinOff, Trash2 } from "lucide-react";
import type { BrowserSpaceSummary } from "@herdr-pocket/protocol";
import {
  getCachedPreviewQuality,
  setCachedPreviewQuality,
  type BrowserSpace,
} from "../lib/browserSpaces";
import { trackBrowserThumbQuality } from "../lib/browserDiagTelemetry";
import { analyzePreviewPixels, isValidPreviewDimensions } from "../lib/browserPreviewGuard";
import {
  classifySpaceLifecycle,
  formatReadableHost,
  formatSpaceDisplayTitle,
  type HubSpaceEntryLike,
} from "../lib/browserSpaceDisplay";
import { useBrowserPanelGovernance } from "../lib/browserPanelHibernation";
import {
  portalStore,
  selectPortalFrame,
  selectPortalItem,
  subscribePortalFrames,
} from "../lib/portalClient";
import { computeCoverFrameRect } from "../lib/portalStageCoords";
import { AiBrowserCursorOverlay } from "./AiBrowserCursorOverlay";
import { BrowserTabIndexStrip } from "./BrowserTabIndexStrip";

export type HubEngineKind = "native" | "ai" | "remote";

export interface HubSpaceEntry extends HubSpaceEntryLike {
  engineKind?: HubEngineKind;
  nativeSpace?: BrowserSpace;
  space: BrowserSpaceSummary;
}

function isBlankOrLocalPreviewUrl(rawUrl?: string): boolean {
  const trimmed = (rawUrl ?? "").trim();
  if (!trimmed) return true;
  const lower = trimmed.toLowerCase();
  return lower === "about:blank" || lower.startsWith("about:") || lower.startsWith("file://");
}

function inferSourceTag(entry: HubSpaceEntry): { label: string; title: string; isEphemeral: boolean } {
  const { space, hostName, isLocalHost, engineKind } = entry;
  const profileLabel = space.profileLabel || "";
  const isEphemeral = Boolean(
    space.profileId?.startsWith("ephemeral") || profileLabel.includes("临时") || profileLabel.includes("无痕"),
  );
  if (engineKind === "native") {
    return { label: "原生", title: "原生浏览器", isEphemeral: false };
  }
  if (!isLocalHost) {
    return { label: hostName, title: `远端电脑「${hostName}」`, isEphemeral };
  }
  if (isEphemeral) {
    return { label: "无痕", title: "无痕空间", isEphemeral: true };
  }
  if (/chrome/i.test(profileLabel)) {
    return { label: "Chrome", title: "Chrome 登录态", isEphemeral: false };
  }
  return { label: "AI 引擎", title: "AI 浏览器", isEphemeral: false };
}

export interface BrowserHubCardProps {
  index: number;
  entry: HubSpaceEntry;
  closing: boolean;
  busyAction?: boolean;
  docHidden: boolean;
  previewMode: boolean;
  onOpen: (entry: HubSpaceEntry, pageLabel?: string) => void;
  onSplitOpen: (entry: HubSpaceEntry) => void;
  onHibernateSpace: (entry: HubSpaceEntry) => void;
  onTogglePinSpace: (entry: HubSpaceEntry) => void;
  onCloseSpace: (entry: HubSpaceEntry) => void;
  indexBadge?: ReactNode;
  renderPreviewImg?: (ctx: { imgSrc: string; isLiveFrame: boolean; alt: string; onFailed: () => void }) => ReactNode;
}

export const BrowserHubCard = memo(function BrowserHubCard(props: BrowserHubCardProps) {
  const {
    index,
    entry,
    closing,
    busyAction = false,
    docHidden,
    previewMode,
    onOpen,
    onSplitOpen,
    onHibernateSpace,
    onTogglePinSpace,
    onCloseSpace,
    indexBadge,
    renderPreviewImg,
  } = props;
  const { space } = entry;
  const gov = useBrowserPanelGovernance();
  const portalId = space.portalId || `ptl-aib-${space.id}`;
  const frame = portalStore.use((s) =>
    entry.engineKind === "native" ? undefined : selectPortalFrame(s, entry.hostId, portalId),
  );
  const livePortal = portalStore.use((s) =>
    entry.engineKind === "native" ? undefined : selectPortalItem(s, entry.hostId, portalId),
  );
  const liveFrameSrc = frame?.data ? `data:${frame.mime || "image/jpeg"};base64,${frame.data}` : null;
  const [imgFailed, setImgFailed] = useState(false);
  const previewRef = useRef<HTMLDivElement | null>(null);
  const [previewDims, setPreviewDims] = useState<{ w: number; h: number }>({ w: 280, h: 175 });
  const activePage = space.pages.find((p) => p.active) ?? space.pages[0];
  const hasNavigatedPreviewPage = !isBlankOrLocalPreviewUrl(activePage?.url);

  const effectiveOwnership = livePortal?.aiBrowserOwnership ?? space.ownership;
  const effectiveCursor = livePortal !== undefined ? livePortal.aiBrowserCursor : space.cursor;
  const effectiveEntry = useMemo<HubSpaceEntry>(
    () => (effectiveOwnership === space.ownership ? entry : { ...entry, space: { ...space, ownership: effectiveOwnership } }),
    [effectiveOwnership, entry, space],
  );
  const lifecycle = classifySpaceLifecycle(effectiveEntry, gov);

  const imgSrc =
    !lifecycle.isHibernated && !imgFailed && hasNavigatedPreviewPage
      ? liveFrameSrc || (space.previewDataUrl && space.previewDataUrl.startsWith("data:image/") ? space.previewDataUrl : null)
      : null;

  useEffect(() => {
    setImgFailed(false);
  }, [liveFrameSrc, space.previewDataUrl]);

  useEffect(() => {
    if (entry.engineKind === "native" || typeof ResizeObserver === "undefined") return;
    const el = previewRef.current;
    if (!el) return;
    const measure = () => {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        const w = Math.round(r.width);
        const h = Math.round(r.height);
        setPreviewDims((prev) => (prev.w === w && prev.h === h ? prev : { w, h }));
      }
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [entry.engineKind]);

  useEffect(() => {
    if (previewMode || entry.engineKind === "native" || docHidden || lifecycle.isHibernated) return;
    if (effectiveOwnership !== "agentWorking" && effectiveOwnership !== "agentHandoff") return;
    if (!entry.hostId || entry.hostId === "__local__") return;
    return subscribePortalFrames(entry.hostId, portalId, {
      fps: 8,
      maxWidth: 480,
      quality: 48,
    });
  }, [docHidden, effectiveOwnership, entry.engineKind, entry.hostId, lifecycle.isHibernated, portalId, previewMode]);

  const contentW = frame?.width || effectiveCursor?.viewportW || livePortal?.width || 1280;
  const contentH = frame?.height || effectiveCursor?.viewportH || livePortal?.height || 820;
  const coverStageRect = useMemo(
    () => computeCoverFrameRect(previewDims.w, previewDims.h, contentW, contentH),
    [contentH, contentW, previewDims.h, previewDims.w],
  );

  const handlePreviewImageLoad = useCallback(
    (e: React.SyntheticEvent<HTMLImageElement>) => {
      if (liveFrameSrc) return;
      const srcKey = space.previewDataUrl || "";
      if (srcKey) {
        const cached = getCachedPreviewQuality(srcKey);
        if (cached) {
          if (!cached.valid) setImgFailed(true);
          return;
        }
      }
      const img = e.currentTarget;
      const nw = img.naturalWidth || img.width || 0;
      const nh = img.naturalHeight || img.height || 0;
      if (nw > 0 && nh > 0 && !isValidPreviewDimensions(nw, nh)) {
        if (srcKey) {
          setCachedPreviewQuality(srcKey, {
            valid: false,
            width: nw,
            height: nh,
            maxChannelStd: 0,
            dominantRatio: 1,
            reason: "invalid_dimensions",
          });
        }
        trackBrowserThumbQuality({
          spaceId: space.id,
          width: nw,
          height: nh,
          maxChannelStd: 0,
          dominantRatio: 1,
          accepted: false,
          reason: "invalid_dimensions",
        });
        setImgFailed(true);
        return;
      }
      if (typeof document === "undefined") return;
      try {
        const canvas = document.createElement("canvas");
        canvas.width = 32;
        canvas.height = 20;
        const ctx = canvas.getContext("2d");
        if (!ctx) return;
        ctx.drawImage(img, 0, 0, 32, 20);
        const { data } = ctx.getImageData(0, 0, 32, 20);
        const quality = analyzePreviewPixels(data, 32, 20);
        if (srcKey) {
          setCachedPreviewQuality(srcKey, {
            valid: quality.valid,
            width: nw || 32,
            height: nh || 20,
            maxChannelStd: quality.maxChannelStd,
            dominantRatio: quality.dominantRatio,
            ...(quality.reason ? { reason: quality.reason } : {}),
          });
        }
        trackBrowserThumbQuality({
          spaceId: space.id,
          width: nw || 32,
          height: nh || 20,
          maxChannelStd: quality.maxChannelStd,
          dominantRatio: quality.dominantRatio,
          accepted: quality.valid,
          ...(quality.reason ? { reason: quality.reason } : {}),
        });
        if (!quality.valid) setImgFailed(true);
      } catch {
        // Ignore cross-origin / unavailable canvas contexts.
      }
    },
    [liveFrameSrc, space.id, space.previewDataUrl],
  );

  const display = formatSpaceDisplayTitle({
    spaceName: space.name,
    pageTitle: activePage?.title,
    url: activePage?.url,
  });
  const domain = display.domain || formatReadableHost(activePage?.url);
  const source = inferSourceTag(entry);
  const pagesNote = space.pages.length > 1 ? ` · ${space.pages.length}页` : "";
  const canHibernate = !lifecycle.isHibernated && !lifecycle.isHandoff;

  return (
    <article
      className={`bhub-card${lifecycle.isWorking ? " is-working" : ""}${lifecycle.isHandoff ? " is-handoff" : ""}${
        lifecycle.isUserTakenOverAi ? " is-user" : ""
      }${lifecycle.isHibernated ? " is-hibernated" : ""}${lifecycle.isPinned ? " is-pinned" : ""}`}
      data-testid={`browser-space-card-${space.id}`}
      data-ownership={effectiveOwnership}
      data-hibernated={lifecycle.isHibernated ? "1" : "0"}
      data-pinned={lifecycle.isPinned ? "1" : "0"}
      data-native-preview={
        !lifecycle.isHibernated && hasNavigatedPreviewPage && entry.engineKind === "native"
          ? entry.nativeSpace?.activeTabId
          : undefined
      }
    >
      <button type="button" className="bhub-card-main" onClick={() => onOpen(entry)}>
        <div className="ego-hub-card-ring">
          <div className="bhub-preview" ref={previewRef}>
            {imgSrc ? (
              renderPreviewImg ? (
                renderPreviewImg({ imgSrc, isLiveFrame: Boolean(liveFrameSrc), alt: space.name, onFailed: () => setImgFailed(true) })
              ) : (
                <img
                  className="bhub-preview-img"
                  src={imgSrc}
                  alt={space.name}
                  draggable={false}
                  onLoad={handlePreviewImageLoad}
                  onError={() => setImgFailed(true)}
                />
              )
            ) : (
              <div className="bhub-preview-fallback">
                <div className="bhub-preview-chrome">
                  <span className="bhub-preview-dots" aria-hidden="true">
                    <span />
                    <span />
                    <span />
                  </span>
                  <span className="bhub-preview-domain mono truncate">{domain}</span>
                </div>
                <div className="bhub-preview-body">
                  <div className="bhub-preview-page-title">{display.title}</div>
                  {display.subtitle ? (
                    <div className="bhub-preview-url mono truncate">{display.subtitle}</div>
                  ) : (
                    <div className="bhub-preview-url truncate">
                      {entry.engineKind === "native"
                        ? "原生浏览器"
                        : !entry.isLocalHost
                          ? `远端 · ${entry.hostName}`
                          : "输入网址或交给 AI 浏览"}
                    </div>
                  )}
                  {lifecycle.isHibernated ? (
                    <div className="bhub-preview-status-note is-hibernated truncate">
                      已休眠释放内存 · 点击立即恢复
                    </div>
                  ) : space.handoffReason || space.statusText ? (
                    <div className="bhub-preview-status-note truncate">
                      {space.handoffReason || space.statusText}
                    </div>
                  ) : null}
                </div>
              </div>
            )}
            {entry.engineKind !== "native" && !lifecycle.isHibernated ? (
              <AiBrowserCursorOverlay
                cursor={effectiveCursor}
                ownership={effectiveOwnership}
                stageRect={coverStageRect}
                surface="hub"
                spaceId={space.id}
                portalId={portalId}
                pageKey={activePage?.label ?? space.activePage}
                hidden={docHidden}
              />
            ) : null}
          </div>
        </div>

        <div className="bhub-card-foot">
          <div className="bhub-card-foot-left">
            {indexBadge ?? (
              <span className="bhub-space-idx mono" title={`浏览器空间 #${index + 1}`}>
                {index + 1}
              </span>
            )}
            {lifecycle.isHandoff ? (
              <span className="bhub-state-pill is-handoff">需要你处理</span>
            ) : lifecycle.isHibernated ? (
              <span className="bhub-state-pill is-hibernated">已休眠</span>
            ) : lifecycle.isWorking ? (
              <span className="bhub-state-pill is-working">AI 中</span>
            ) : lifecycle.isUserTakenOverAi ? (
              <span className="bhub-state-pill is-user">已接管</span>
            ) : (
              <span className="bhub-state-pill is-active">运行中</span>
            )}
            {lifecycle.isAiTemp ? <span className="bhub-state-pill is-ai-temp">AI 临时</span> : null}
            {lifecycle.isPinned ? <span className="bhub-state-pill is-pinned">已固定</span> : null}
            <span className="bhub-card-name truncate" title={space.name}>
              {space.name}
            </span>
          </div>
          <span
            className={`ego-card-source truncate${source.isEphemeral ? " is-ephemeral" : ""}`}
            title={source.title}
          >
            {source.label}
            {pagesNote}
          </span>
        </div>
      </button>

      <div className="bhub-card-actions">
        {space.pages.length > 0 ? (
          <div className="bhub-card-actions-meta">
            <BrowserTabIndexStrip
              pages={space.pages}
              maxVisible={6}
              aiWorking={lifecycle.isWorking || lifecycle.isHandoff}
              compact
              className="bhub-card-page-strip"
              ariaLabel={`${space.name} 标签页`}
              onSelectPage={(page) => onOpen(entry, page.label)}
            />
          </div>
        ) : null}
        <div className="bhub-card-actions-btns">
          <button
            type="button"
            className={`bhub-quick-btn${lifecycle.isPinned ? " is-active-pin" : ""}`}
            data-testid={`browser-space-pin-${space.id}`}
            aria-label={lifecycle.isPinned ? `取消固定空间 ${space.name}` : `固定空间 ${space.name}`}
            aria-pressed={lifecycle.isPinned}
            title={lifecycle.isPinned ? "取消固定（恢复自动回收）" : "固定空间（免受自动回收和一键清理）"}
            disabled={closing || busyAction}
            onClick={() => onTogglePinSpace(entry)}
          >
            {lifecycle.isPinned ? <PinOff size={12} /> : <Pin size={12} />}
            <span>{lifecycle.isPinned ? "已固定" : "固定"}</span>
          </button>

          {canHibernate ? (
            <button
              type="button"
              className="bhub-quick-btn"
              data-testid={`browser-space-hibernate-${space.id}`}
              aria-label={`休眠空间 ${space.name}`}
              title="休眠释放内存（保留网址，点击可随时恢复）"
              disabled={closing || busyAction}
              onClick={() => onHibernateSpace(entry)}
            >
              <Moon size={12} />
              <span>休眠</span>
            </button>
          ) : null}

          <button
            type="button"
            className="bhub-quick-btn"
            title="在当前工作区右侧分屏打开"
            onClick={() => onSplitOpen(entry)}
          >
            <Columns2 size={12} />
            <span>分屏</span>
          </button>

          <button
            type="button"
            className="bhub-quick-btn is-danger"
            aria-label={`删除空间 ${space.name}`}
            title="删除空间"
            disabled={closing}
            onClick={() => onCloseSpace(entry)}
          >
            <Trash2 size={12} />
          </button>
        </div>
      </div>
    </article>
  );
});
