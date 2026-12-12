import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { AlertTriangle, ChevronDown, RefreshCw, Terminal, X } from "lucide-react";
import {
  usageQuotaSummary,
  fmtLatencyClean,
  fmtPctClean,
  formatOutputRate,
  sessionTotals,
  type Agent,
  type AgentUsageReport,
  type TurnTelemetryMetrics,
} from "@herdr-pocket/protocol";
import { quotaAlertPrefsStore } from "../lib/hostQuotasStore";
import { ModelBrandIcon } from "./ModelBrandIcon";
import { PocketIconButton } from "./PocketUI";

const USAGE_PORTAL_Z_INDEX = 56;
const USAGE_PORTAL_VIEWPORT_MARGIN_PX = 12;
const USAGE_PORTAL_ANCHOR_GAP_PX = 8;
const USAGE_PORTAL_MIN_WIDTH_PX = 280;
const USAGE_PORTAL_NARROW_MIN_WIDTH_PX = 200;
const USAGE_PORTAL_COMPACT_ANCHOR_WIDTH_PX = 440;
const USAGE_PORTAL_MAX_WIDTH_PX = 560;
const USAGE_PORTAL_WIDTH_INSET_PX = 12;
const USAGE_PORTAL_MIN_HEIGHT_PX = 180;
const USAGE_PORTAL_FALLBACK_ANCHOR_WIDTH_PX = 28;
const USAGE_PORTAL_FALLBACK_ANCHOR_RIGHT_INSET_PX = 8;
const USAGE_PORTAL_FALLBACK_PANE_HEAD_HEIGHT_PX = 32;

const useIsomorphicLayoutEffect = typeof document !== "undefined" ? useLayoutEffect : useEffect;

export interface UsageAnchorRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

interface UsagePortalPlacement {
  left: number;
  top?: number;
  bottom?: number;
  width: number;
  maxHeight: number;
}

function toUsageAnchorRect(r: DOMRectReadOnly | UsageAnchorRect): UsageAnchorRect {
  return {
    left: r.left,
    top: r.top,
    right: r.right,
    bottom: r.bottom,
    width: r.width,
    height: r.height,
  };
}

function resolveLiveTopAnchor(
  anchorEl: HTMLElement | null | undefined,
  anchorRef: RefObject<HTMLElement | null> | undefined,
  fallbackRect: UsageAnchorRect | null | undefined,
): { rect: UsageAnchorRect | null; paneBounds: UsageAnchorRect | null } {
  const paneHead = anchorEl?.isConnected ? anchorEl.closest(".v3-pane-head") : null;
  const rawHeadRect = paneHead ? paneHead.getBoundingClientRect() : null;
  const validPaneHeadRect =
    rawHeadRect && rawHeadRect.width > 0 && rawHeadRect.height > 0 ? toUsageAnchorRect(rawHeadRect) : null;

  const paneRoot = anchorRef?.current?.isConnected ? anchorRef.current : null;
  const rawRootRect = paneRoot ? paneRoot.getBoundingClientRect() : null;
  const validPaneRootRect =
    rawRootRect && rawRootRect.width > 0 && rawRootRect.height > 0 ? toUsageAnchorRect(rawRootRect) : null;

  const paneBounds = validPaneHeadRect ?? validPaneRootRect;

  if (anchorEl?.isConnected) {
    const r = anchorEl.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) {
      return { rect: toUsageAnchorRect(r), paneBounds };
    }
    if (validPaneHeadRect) {
      const right = Math.max(
        validPaneHeadRect.left + USAGE_PORTAL_FALLBACK_ANCHOR_WIDTH_PX,
        validPaneHeadRect.right - USAGE_PORTAL_FALLBACK_ANCHOR_RIGHT_INSET_PX,
      );
      return {
        rect: {
          left: right - USAGE_PORTAL_FALLBACK_ANCHOR_WIDTH_PX,
          right,
          top: validPaneHeadRect.top,
          bottom: validPaneHeadRect.bottom,
          width: USAGE_PORTAL_FALLBACK_ANCHOR_WIDTH_PX,
          height: validPaneHeadRect.height,
        },
        paneBounds: validPaneHeadRect,
      };
    }
  }

  if (validPaneRootRect) {
    const right = Math.max(
      validPaneRootRect.left + USAGE_PORTAL_FALLBACK_ANCHOR_WIDTH_PX,
      validPaneRootRect.right - USAGE_PORTAL_FALLBACK_ANCHOR_RIGHT_INSET_PX,
    );
    return {
      rect: {
        left: right - USAGE_PORTAL_FALLBACK_ANCHOR_WIDTH_PX,
        right,
        top: validPaneRootRect.top,
        bottom: validPaneRootRect.top + USAGE_PORTAL_FALLBACK_PANE_HEAD_HEIGHT_PX,
        width: USAGE_PORTAL_FALLBACK_ANCHOR_WIDTH_PX,
        height: USAGE_PORTAL_FALLBACK_PANE_HEAD_HEIGHT_PX,
      },
      paneBounds: validPaneRootRect,
    };
  }

  if (fallbackRect && fallbackRect.width > 0 && fallbackRect.height > 0) {
    if (typeof window !== "undefined") {
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const maxW = Math.max(1, vw - USAGE_PORTAL_VIEWPORT_MARGIN_PX * 2);
      const maxH = Math.max(1, vh - USAGE_PORTAL_VIEWPORT_MARGIN_PX * 2);
      const w = Math.min(fallbackRect.width, maxW);
      const h = Math.min(fallbackRect.height, maxH);
      const maxL = Math.max(
        USAGE_PORTAL_VIEWPORT_MARGIN_PX,
        vw - w - USAGE_PORTAL_VIEWPORT_MARGIN_PX,
      );
      const maxT = Math.max(
        USAGE_PORTAL_VIEWPORT_MARGIN_PX,
        vh - h - USAGE_PORTAL_VIEWPORT_MARGIN_PX,
      );
      const left = Math.max(USAGE_PORTAL_VIEWPORT_MARGIN_PX, Math.min(fallbackRect.left, maxL));
      const top = Math.max(USAGE_PORTAL_VIEWPORT_MARGIN_PX, Math.min(fallbackRect.top, maxT));
      return {
        rect: { left, top, right: left + w, bottom: top + h, width: w, height: h },
        paneBounds: null,
      };
    }
    return { rect: fallbackRect, paneBounds: null };
  }

  return { rect: null, paneBounds: null };
}

function computeUsagePortalPlacement(
  anchor: HTMLElement | null | undefined,
  anchorRect?: UsageAnchorRect | null,
  paneBounds?: UsageAnchorRect | null,
): UsagePortalPlacement | null {
  if (typeof window === "undefined") return null;
  const viewportW = window.innerWidth;
  const viewportH = window.innerHeight;
  const viewportInnerW = Math.max(1, viewportW - USAGE_PORTAL_VIEWPORT_MARGIN_PX * 2);
  const viewportInnerH = Math.max(1, viewportH - USAGE_PORTAL_VIEWPORT_MARGIN_PX * 2);
  const maxViewportH = viewportInnerH;

  if (anchorRect) {
    const rect = anchorRect;
    if (rect.width <= 0 || rect.height <= 0) return null;
    const maxAllowedW = viewportInnerW;
    const hasPaneBounds = Boolean(paneBounds && paneBounds.width > 0 && paneBounds.height > 0);
    const effectivePaneLeft = hasPaneBounds
      ? Math.max(
          USAGE_PORTAL_VIEWPORT_MARGIN_PX,
          Math.round(paneBounds!.left + USAGE_PORTAL_ANCHOR_GAP_PX),
        )
      : USAGE_PORTAL_VIEWPORT_MARGIN_PX;
    const effectivePaneRight = hasPaneBounds
      ? Math.min(
          viewportW - USAGE_PORTAL_VIEWPORT_MARGIN_PX,
          Math.round(paneBounds!.right - USAGE_PORTAL_ANCHOR_GAP_PX),
        )
      : viewportW - USAGE_PORTAL_VIEWPORT_MARGIN_PX;
    const effectivePaneAvailW = effectivePaneRight - effectivePaneLeft;
    const paneMaxW = hasPaneBounds
      ? Math.max(USAGE_PORTAL_NARROW_MIN_WIDTH_PX, effectivePaneAvailW)
      : maxAllowedW;
    const desiredW = Math.min(
      Math.max(
        USAGE_PORTAL_COMPACT_ANCHOR_WIDTH_PX,
        Math.round(rect.width - USAGE_PORTAL_WIDTH_INSET_PX),
      ),
      USAGE_PORTAL_MAX_WIDTH_PX,
    );
    const width = Math.min(desiredW, maxAllowedW, paneMaxW);
    const preferredLeft =
      rect.width < USAGE_PORTAL_COMPACT_ANCHOR_WIDTH_PX
        ? Math.round(rect.right - width)
        : Math.round(rect.left + (rect.width - width) / 2);
    const viewportMinLeft = USAGE_PORTAL_VIEWPORT_MARGIN_PX;
    const viewportMaxLeft = Math.max(
      viewportMinLeft,
      viewportW - width - USAGE_PORTAL_VIEWPORT_MARGIN_PX,
    );
    let minLeft = viewportMinLeft;
    let maxLeft = viewportMaxLeft;
    if (hasPaneBounds && effectivePaneAvailW >= width) {
      const paneMinLeft = Math.max(viewportMinLeft, effectivePaneLeft);
      const paneMaxLeft = Math.min(viewportMaxLeft, effectivePaneRight - width);
      if (paneMinLeft <= paneMaxLeft) {
        minLeft = paneMinLeft;
        maxLeft = paneMaxLeft;
      }
    }
    const left = Math.max(minLeft, Math.min(preferredLeft, maxLeft));

    const availAbove = Math.floor(rect.top - USAGE_PORTAL_ANCHOR_GAP_PX - USAGE_PORTAL_VIEWPORT_MARGIN_PX);
    if (availAbove >= USAGE_PORTAL_MIN_HEIGHT_PX) {
      const bottom = Math.max(
        USAGE_PORTAL_VIEWPORT_MARGIN_PX,
        Math.round(viewportH - (rect.top - USAGE_PORTAL_ANCHOR_GAP_PX)),
      );
      const maxAboveHeight = Math.min(
        viewportInnerH,
        availAbove,
        Math.max(1, viewportH - bottom - USAGE_PORTAL_VIEWPORT_MARGIN_PX),
      );
      return {
        left,
        bottom,
        width,
        maxHeight: maxAboveHeight,
      };
    }

    const belowTop = Math.max(
      USAGE_PORTAL_VIEWPORT_MARGIN_PX,
      Math.round(rect.bottom + USAGE_PORTAL_ANCHOR_GAP_PX),
    );
    const availBelow = Math.floor(viewportH - belowTop - USAGE_PORTAL_VIEWPORT_MARGIN_PX);
    if (availBelow >= USAGE_PORTAL_MIN_HEIGHT_PX) {
      return {
        left,
        top: belowTop,
        width,
        maxHeight: Math.min(viewportInnerH, availBelow),
      };
    }

    return {
      left,
      top: USAGE_PORTAL_VIEWPORT_MARGIN_PX,
      width,
      maxHeight: viewportInnerH,
    };
  }

  if (!anchor) return null;
  const rect = anchor.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;
  const maxAllowedW = viewportInnerW;
  const desiredW = Math.min(
    Math.max(USAGE_PORTAL_MIN_WIDTH_PX, Math.round(rect.width - USAGE_PORTAL_WIDTH_INSET_PX)),
    USAGE_PORTAL_MAX_WIDTH_PX,
  );
  const width = Math.min(desiredW, maxAllowedW);
  const centeredLeft = Math.round(rect.left + (rect.width - width) / 2);
  const left = Math.max(
    USAGE_PORTAL_VIEWPORT_MARGIN_PX,
    Math.min(centeredLeft, viewportW - width - USAGE_PORTAL_VIEWPORT_MARGIN_PX),
  );
  const availAbove = Math.floor(rect.top - USAGE_PORTAL_ANCHOR_GAP_PX - USAGE_PORTAL_VIEWPORT_MARGIN_PX);
  if (availAbove >= USAGE_PORTAL_MIN_HEIGHT_PX) {
    return {
      left,
      bottom: Math.max(
        USAGE_PORTAL_VIEWPORT_MARGIN_PX,
        Math.round(viewportH - (rect.top - USAGE_PORTAL_ANCHOR_GAP_PX)),
      ),
      width,
      maxHeight: Math.min(maxViewportH, availAbove),
    };
  }
  return {
    left,
    top: USAGE_PORTAL_VIEWPORT_MARGIN_PX,
    width,
    maxHeight: maxViewportH,
  };
}

function pctTone(pct: number): "ok" | "warn" | "bad" {
  if (pct >= 85) return "bad";
  if (pct >= 65) return "warn";
  return "ok";
}

function fmtTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) {
    const k = n / 1_000;
    return k >= 100 ? `${Math.round(k)}k` : `${k.toFixed(1)}k`;
  }
  return String(Math.round(n));
}

function fmtUsd(cost: number, unpricedSteps: number, totalSteps: number): string {
  if (totalSteps > 0 && unpricedSteps >= totalSteps && cost === 0) return "未计价";
  if (cost >= 1) return `$${cost.toFixed(2)}`;
  if (cost >= 0.01) return `$${cost.toFixed(3)}`;
  if (cost > 0) return `$${cost.toFixed(4)}`;
  return "$0.00";
}

function formatEffortTag(level?: string): string {
  if (!level) return "";
  const k = level.trim().toLowerCase();
  if (k === "xhigh") return "XHigh";
  if (!k) return "";
  return k.charAt(0).toUpperCase() + k.slice(1);
}

function UsageTotals({ session: s }: { session: NonNullable<AgentUsageReport["session"]> }) {
  const t = sessionTotals(s);
  const subCount = s.subagentCount ?? 0;
  const todayUnpriced = s.todayUnpricedSteps ?? s.unpricedSteps;
  return (
    <details className="usage-totals">
      <summary>
        <span>今日 <b className="mono">{fmtUsd(t.todayCost, todayUnpriced, t.todaySteps)}</b></span>
        <span>会话 <b className="mono">{fmtUsd(t.cost, t.unpriced, t.steps)}</b></span>
        <span className="mono">{fmtTokens(t.input + t.output)} tok</span>
        <span className="usage-expand">明细 <ChevronDown size={13} /></span>
      </summary>
      <div className="usage-breakdown mono">
        <span>{s.turns} 轮 · {t.steps} 步 · 今日 {t.todaySteps} 步</span>
        <span>入 {fmtTokens(t.input)} · 出 {fmtTokens(t.output)}{t.cache > 0 && ` · 缓存 ${fmtTokens(t.cache)}`}</span>
        {subCount > 0 && <>
          <span>主会话 {s.steps} 步 · {fmtUsd(s.costUsd, s.unpricedSteps, s.steps)}</span>
          <span>含 {subCount} 个子 Agent · {s.subagentSteps ?? 0} 步 · {fmtUsd(s.subagentCostUsd ?? 0, s.subagentUnpricedSteps ?? 0, s.subagentSteps ?? 0)}</span>
          {(s.todaySubagentCostUsd ?? 0) > 0 && <span>今日主会话 {fmtUsd(s.todayCostUsd ?? s.costUsd, todayUnpriced, s.todaySteps ?? s.steps)} · 子 Agent {fmtUsd(s.todaySubagentCostUsd!, 0, s.todaySubagentSteps ?? 0)}</span>}
        </>}
      </div>
    </details>
  );
}

export function AgentUsageCard({
  agent,
  report,
  telemetry,
  loading,
  error,
  onRefresh,
  onClose,
  onRunInTerminal,
  anchorRef,
  anchorEl,
  anchorRect,
}: {
  agent: Agent;
  report: AgentUsageReport | null;
  telemetry: TurnTelemetryMetrics;
  loading: boolean;
  error: string | null;
  onRefresh: () => void;
  onClose: () => void;
  onRunInTerminal?: () => void;
  anchorRef?: RefObject<HTMLElement | null>;
  anchorEl?: HTMLElement | null;
  anchorRect?: UsageAnchorRect | null;
}) {
  const uid = useId();
  const model = report?.model || agent.model || "";
  const effort = formatEffortTag(agent.thinkingLevel);
  const warnRemainingPct = quotaAlertPrefsStore.use((st) => st.warnRemainingPct);
  const { groups, alerts } = useMemo(
    () => usageQuotaSummary(report?.quotas ?? [], agent.harness, model || undefined, warnRemainingPct),
    [agent.harness, model, report?.quotas, warnRemainingPct],
  );
  const [provider, selectProvider] = useState("");
  const active = groups.find((g) => g.providerKey === provider) ?? groups[0];
  const alert = alerts[0];
  const { usedPct, contextTokens, contextLimit, tps, ttftMs, cacheHitPct } = telemetry;
  const speedLabel = telemetry.speedSource === "events" ? "生成" : "轮均";
  const contextText = `${fmtTokens(contextTokens)}${contextLimit ? ` / ${telemetry.contextLimitInferred ? "~" : ""}${fmtTokens(contextLimit)}` : ""}`;
  const cardRef = useRef<HTMLElement | null>(null);
  const [portalPos, setPortalPos] = useState<UsagePortalPlacement | null>(() => {
    if (typeof document === "undefined") return null;
    if (anchorEl || anchorRect) {
      const { rect, paneBounds } = resolveLiveTopAnchor(anchorEl, anchorRef, anchorRect);
      return computeUsagePortalPlacement(anchorRef?.current, rect, paneBounds);
    }
    return computeUsagePortalPlacement(anchorRef?.current);
  });

  useIsomorphicLayoutEffect(() => {
    if ((!anchorRef && !anchorEl && !anchorRect) || typeof window === "undefined" || typeof document === "undefined") {
      setPortalPos(null);
      return;
    }
    const measure = (event?: Event) => {
      if (event?.target instanceof Node && cardRef.current?.contains(event.target)) return;
      const next =
        anchorEl || anchorRect
          ? (() => {
              const { rect, paneBounds } = resolveLiveTopAnchor(anchorEl, anchorRef, anchorRect);
              return computeUsagePortalPlacement(anchorRef?.current, rect, paneBounds);
            })()
          : computeUsagePortalPlacement(anchorRef?.current);
      setPortalPos((prev) => {
        if (!prev && !next) return prev;
        if (
          prev &&
          next &&
          prev.left === next.left &&
          prev.top === next.top &&
          prev.bottom === next.bottom &&
          prev.width === next.width &&
          prev.maxHeight === next.maxHeight
        ) {
          return prev;
        }
        return next;
      });
    };
    measure();
    window.addEventListener("resize", measure);
    window.addEventListener("scroll", measure, true);
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      const targets = new Set<Element>();
      if (anchorEl?.isConnected) {
        targets.add(anchorEl);
        const head = anchorEl.closest(".v3-pane-head");
        if (head) targets.add(head);
      }
      if (anchorRef?.current) {
        targets.add(anchorRef.current);
      }
      if (targets.size > 0) {
        ro = new ResizeObserver(() => measure());
        for (const el of targets) ro.observe(el);
      }
    }
    return () => {
      window.removeEventListener("resize", measure);
      window.removeEventListener("scroll", measure, true);
      ro?.disconnect();
    };
  }, [anchorEl, anchorRef, anchorRect]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (cardRef.current?.contains(target)) return;
      if (
        target instanceof Element &&
        target.closest(
          ".composer-hud-pill, .composer-quota-pill, .v3-pane-quota-chip, .mp-quota-chip, .mp-quota-alert-banner",
        )
      ) {
        return;
      }
      onClose();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [onClose]);

  const usePortal = Boolean((anchorRef || anchorEl || anchorRect) && portalPos && typeof document !== "undefined");
  const cardNode = (
    <section
      ref={cardRef}
      className="usage-card"
      aria-label="上下文与用量仪表盘"
      style={
        usePortal && portalPos
          ? {
              position: "fixed",
              zIndex: USAGE_PORTAL_Z_INDEX,
              left: portalPos.left,
              right: "auto",
              ...(portalPos.top !== undefined
                ? { top: portalPos.top, bottom: "auto" }
                : { top: "auto", bottom: portalPos.bottom }),
              width: portalPos.width,
              maxHeight: portalPos.maxHeight,
              margin: 0,
              display: "flex",
              flexDirection: "column",
              overflowX: "hidden",
              overflowY: "auto",
            }
          : undefined
      }
    >
      <div
        className="usage-card-head"
        style={usePortal ? { position: "sticky", top: 0, zIndex: 2, flexShrink: 0 } : undefined}
      >
        <div className="usage-card-title">
          <ModelBrandIcon model={model} size={16} />
          <span className="mono truncate" title={model}>{model.split("/").pop() || "用量"}</span>
          {effort && <span className="usage-sub">{effort}</span>}
          <span className="usage-sub truncate">{report?.harness || agent.harness}</span>
        </div>
        <div className="usage-card-actions">
          <PocketIconButton
            size="sm"
            aria-label="刷新用量"
            title="刷新本地会话与额度统计"
            onClick={onRefresh}
            disabled={loading}
          >
            <RefreshCw size={13} className={loading ? "spin" : ""} />
          </PocketIconButton>
          {onRunInTerminal && agent.source !== "uniflo" ? (
            <PocketIconButton
              size="sm"
              aria-label="运行 /usage"
              title="在终端运行 /usage"
              onClick={onRunInTerminal}
            >
              <Terminal size={13} />
            </PocketIconButton>
          ) : null}
          <PocketIconButton size="sm" aria-label="关闭用量面板" title="关闭" onClick={onClose}>
            <X size={14} />
          </PocketIconButton>
        </div>
      </div>

      {error && <div className="inline-alert" role="alert">{error}</div>}

      <div className="usage-card-body" aria-busy={loading}>
        <div className="usage-context">
          <div className="usage-context-title">
            <span>上下文 {usedPct !== null && <b className="mono">{fmtPctClean(usedPct)}</b>}</span>
            <span className="mono">{contextTokens || contextLimit ? contextText : loading ? "读取中…" : "暂无读数"}</span>
          </div>
          {usedPct !== null && (
            <div className="usage-track" role="progressbar" aria-label="上下文占用" aria-valuenow={usedPct}
              aria-valuetext={`已用 ${fmtPctClean(usedPct)}，剩余 ${fmtPctClean(telemetry.remainPct!)}`}
              title={`剩余 ${fmtPctClean(telemetry.remainPct!)} · ${fmtTokens(Math.max(0, contextLimit - contextTokens))} tok`}>
              <span className={`usage-vial-wave-front ${pctTone(usedPct)}`} style={{ width: `${usedPct}%` }} />
            </div>
          )}
        </div>
        <div className="usage-metrics">
          <span title={telemetry.speedSource === "events" ? "首字到轮末的输出速度" : "最近一轮输出量 ÷ 从提问到最后一次计量的用时，含工具等待"}>
            {speedLabel} <b className="mono">{tps === null ? "— tok/s" : formatOutputRate(tps)}</b>
          </span>
          {ttftMs !== null && <span>首响 <b className="mono">{fmtLatencyClean(ttftMs)}</b></span>}
          {cacheHitPct !== null && <span>缓存 <b className="mono">{fmtPctClean(cacheHitPct)}</b></span>}
        </div>
        {active && (
          <div className="usage-quota-panel">
            <div className="usage-provider-tabs" role="tablist" aria-label="模型提供商额度切换">
              {groups.map((g, index) => (
                <button key={g.providerKey} type="button" role="tab" id={`${uid}-${index}`}
                  aria-selected={active === g} aria-controls={`${uid}-panel`} tabIndex={active === g ? 0 : -1}
                  className="usage-provider-tab" onClick={() => selectProvider(g.providerKey)}
                  onKeyDown={(e) => {
                    const count = groups.length;
                    const target = { ArrowRight: (index + 1) % count, ArrowLeft: (index + count - 1) % count, Home: 0, End: count - 1 }[e.key];
                    if (target === undefined) return;
                    e.preventDefault();
                    selectProvider(groups[target]!.providerKey);
                    document.getElementById(`${uid}-${target}`)?.focus();
                  }}>
                  {g.title}
                </button>
              ))}
            </div>
            {alert && (
              <div className={`usage-alert sev-${alert.severity}`} data-testid="usage-quota-alert-banner" role="status" title={alert.headline}>
                <AlertTriangle size={13} aria-hidden="true" />
                <span>{alert.providerTitle} {alert.windowLabel} 剩 {fmtPctClean(alert.remainPct)}
                  {alert.pace?.projectedExhaustText ? ` · ${alert.pace.projectedExhaustText}` : alert.resetText ? ` · ${alert.resetText} 重置` : ""}
                  {alerts.length > 1 && ` +${alerts.length - 1}`}
                </span>
              </div>
            )}
            <div role="tabpanel" id={`${uid}-panel`} aria-labelledby={`${uid}-${groups.indexOf(active)}`} className="usage-quota-list">
              {active.bars.map((q, i) => (
                <div key={i} className="usage-quota-row" title={[q.account, q.note, q.pace?.label, q.pace?.projectedExhaustText].filter(Boolean).join(" · ")}>
                  <span>{q.windowLabel}</span>
                  <div className="usage-track" aria-hidden="true">
                    <span className={q.remainPct < 20 ? "bad" : q.remainPct < 50 ? "warn" : ""} style={{ width: `${q.remainPct}%` }} />
                    {q.pace && <i className={`qov-pace-tick status-${q.pace.status}`} style={{ left: `${100 - q.pace.elapsedPct}%` }} />}
                  </div>
                  <b className="mono">剩 {fmtPctClean(q.remainPct)}</b>
                  <span className="mono">{q.resetText && (q.resetText === "即将重置" ? q.resetText : `${q.resetText} 重置`)}</span>
                </div>
              ))}
            </div>
          </div>
        )}
        {report?.session && <UsageTotals session={report.session} />}
      </div>
    </section>
  );

  if (usePortal && typeof document !== "undefined") {
    return createPortal(cardNode, document.body);
  }
  return cardNode;
}
