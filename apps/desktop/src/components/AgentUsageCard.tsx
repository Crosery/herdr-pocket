import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { AlertTriangle, ChevronDown, Gauge, RefreshCw, Terminal, Timer, X, Zap } from "lucide-react";
import {
  usageQuotaSummary,
  selectUsageProvider,
  fmtLatencyClean,
  fmtPctClean,
  formatOutputRate,
  sanitizePlausibleModelId,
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

/**
 * Compacts verbose window labels inside `AgentUsageCard` so narrow rows stay crisp on 1 line
 * (e.g. `5h窗口 · Claude/GPT` -> `5h`, `周额度 · Claude/GPT` -> `周`, `5 小时滑动窗口` -> `5h`).
 * Full provider/model notes stay in the row's native `title` tooltip.
 */
export function compactUsageWindowLabel(rawLabel: string): string {
  const trimmed = rawLabel.trim();
  if (!trimmed) return "窗口";
  const head = trimmed.split("·")[0]?.trim() || trimmed;
  if (/^5\s*(?:h|小时)/i.test(head)) return "5h";
  if (/^(?:7\s*(?:d|天)|周)/.test(head)) return "周";
  if (/^(?:30\s*(?:d|天)|月)/.test(head)) return "月";
  if (/^(?:24\s*(?:h|小时)|日|今日)/.test(head)) return "日";
  return head.replace(/(?:滑动)?窗口|额度|模型/g, "").trim() || head;
}

function formatContextScaleMark(tokens: number): string {
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return Number.isInteger(m) ? `${m}M` : `${m.toFixed(1)}M`;
  }
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}k`;
  return String(Math.round(tokens));
}

function ContextGauge({ pct, limit, uid }: { pct: number; limit: number; uid: string }) {
  const clamped = Math.max(0, Math.min(100, pct));
  const tone = pctTone(clamped);
  const tubeTop = 10;
  const tubeHeight = 136;
  const fillFraction = clamped / 100;
  const fillHeight = tubeHeight * fillFraction;
  const surfaceY = tubeTop + tubeHeight - fillHeight;
  const bubbleAnchorBase = Math.max(6, Math.min(fillHeight - 4, 28));

  const stops = tone === "bad" ? ["var(--blush-text)", "var(--blush-text)"]
    : tone === "warn" ? ["var(--warn-text)", "var(--blush-text)"]
      : ["var(--usage-water-light)", "var(--usage-water-deep)"];

  const ticks = limit > 0
    ? [
        { label: formatContextScaleMark(limit * 0.75), topPct: "25%" },
        { label: formatContextScaleMark(limit * 0.5), topPct: "50%" },
        { label: formatContextScaleMark(limit * 0.25), topPct: "75%" },
      ]
    : [
        { label: "75%", topPct: "25%" },
        { label: "50%", topPct: "50%" },
        { label: "25%", topPct: "75%" },
      ];

  const frontWaveFillD =
    "M 0 0 Q 14 -2.8, 28 0 T 56 0 T 84 0 T 112 0 T 140 0 T 168 0 L 168 160 L 0 160 Z";
  const frontCrestD = "M 0 0 Q 14 -2.8, 28 0 T 56 0 T 84 0 T 112 0 T 140 0 T 168 0";
  const backWaveFillD =
    "M -48 -1 Q -36 -3.6, -24 -1 T 0 -1 T 24 -1 T 48 -1 T 72 -1 T 96 -1 T 120 -1 L 120 160 L -48 160 Z";

  return (
    <div className="usage-vial-stage" aria-hidden="true">
      <svg
          className="usage-vial-svg"
          viewBox="0 0 64 158"
          width="48"
          height="124"
          aria-hidden="true"
        >
          <defs>
            <clipPath id={`${uid}-clip`}>
              <rect x="10" y="10" width="44" height="136" rx="22" ry="22" />
            </clipPath>
            <linearGradient id={`${uid}-liq`} x1="0" y1="0" x2="0" y2="0.72">
              <stop offset="0%" stopColor={stops[0]} stopOpacity="0.96" />
              <stop offset="100%" stopColor={stops[1]} stopOpacity="0.94" />
            </linearGradient>
            <linearGradient id={`${uid}-glass`} x1="0" y1="0" x2="1" y2="0">
              <stop offset="0%" stopColor="rgba(255,255,255,0.22)" />
              <stop offset="28%" stopColor="rgba(255,255,255,0.03)" />
              <stop offset="82%" stopColor="rgba(255,255,255,0.02)" />
              <stop offset="100%" stopColor="rgba(255,255,255,0.16)" />
            </linearGradient>
          </defs>

          {/* Outer vial cavity */}
          <rect
            x="10"
            y="10"
            width="44"
            height="136"
            rx="22"
            ry="22"
            fill="var(--usage-vial-bg)"
            stroke="var(--usage-vial-border)"
            strokeWidth="1.5"
          />

          {/* Liquid fill clipped to glass cavity; GPU compositor transform-only waves */}
          <g clipPath={`url(#${uid}-clip)`}>
            <g
              className="usage-vial-level"
              transform={`translate(0 ${surfaceY.toFixed(1)})`}
              opacity={clamped > 0 ? 1 : 0}
            >
              <g className="usage-vial-wave-back">
                <path d={backWaveFillD} fill={stops[0]} fillOpacity="0.38" />
              </g>
              <g className="usage-vial-wave-front">
                <path d={frontWaveFillD} fill={`url(#${uid}-liq)`} />
                <path
                  d={frontCrestD}
                  fill="none"
                  stroke="rgba(255,255,255,0.68)"
                  strokeWidth="1.35"
                />
              </g>
              {fillFraction >= 0.1 ? (
                <>
                  <circle
                    className="usage-vial-bubble b1"
                    cx="22"
                    cy={Math.min(bubbleAnchorBase, 19).toFixed(1)}
                    r="1.6"
                    fill="rgba(255,255,255,0.52)"
                  />
                  <circle
                    className="usage-vial-bubble b2"
                    cx="37"
                    cy={Math.min(bubbleAnchorBase, 25).toFixed(1)}
                    r="1.2"
                    fill="rgba(255,255,255,0.42)"
                  />
                  <circle
                    className="usage-vial-bubble b3"
                    cx="30"
                    cy={Math.min(bubbleAnchorBase, 14).toFixed(1)}
                    r="1.0"
                    fill="rgba(255,255,255,0.36)"
                  />
                </>
              ) : null}
            </g>
          </g>

          {/* Glass reflection overlay & crisp rim */}
          <rect
            x="10"
            y="10"
            width="44"
            height="136"
            rx="22"
            ry="22"
            fill={`url(#${uid}-glass)`}
            stroke="var(--usage-vial-rim)"
            strokeWidth="1.25"
          />
          <rect x="16" y="22" width="4" height="106" rx="2" fill="rgba(255,255,255,0.22)" />
        </svg>

        <div className="usage-vial-ticks mono" aria-hidden="true">
          {ticks.map((tk) => (
            <div key={tk.topPct} className="usage-vial-tick" style={{ top: tk.topPct }}>
              <span className="usage-vial-dash" />
              <span>{tk.label}</span>
            </div>
          ))}
        </div>
      </div>
  );
}

function UsageTotals({ session: s }: { session: NonNullable<AgentUsageReport["session"]> }) {
  const t = sessionTotals(s);
  const subCount = s.subagentCount ?? 0;
  const todayUnpriced = s.todayUnpricedSteps ?? s.unpricedSteps;
  return (
    <details className="usage-totals">
      <summary>
        {t.costScope === "both" && <span>今日 <b className="mono">{fmtUsd(t.todayCost, todayUnpriced, t.todaySteps)}</b></span>}
        <span>{t.costScope === "same" ? "今日与会话" : "会话"} <b className="mono">{fmtUsd(t.cost, t.unpriced, t.steps)}</b></span>
        <span>Token <b className="mono">{fmtTokens(t.input + t.output)}</b></span>
        <span className="usage-expand">明细 <ChevronDown size={13} /></span>
      </summary>
      <div className="usage-breakdown mono">
        <span>{s.turns} 轮 · {t.steps} 步{t.costScope === "both" && ` · 今日 ${t.todaySteps} 步`}</span>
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
  const model = sanitizePlausibleModelId(report?.model) || sanitizePlausibleModelId(agent.model) || "";
  const effort = formatEffortTag(agent.thinkingLevel);
  const warnRemainingPct = quotaAlertPrefsStore.use((st) => st.warnRemainingPct);
  const summary = useMemo(
    () => usageQuotaSummary(report?.quotas ?? [], agent.harness, model || undefined, warnRemainingPct),
    [agent.harness, model, report?.quotas, warnRemainingPct],
  );
  const [provider, selectProvider] = useState("");
  const { groups } = summary;
  const { active, alerts, hint } = selectUsageProvider(summary, provider);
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
    let roRaf: number | null = null;
    const scheduleMeasure = () => {
      if (typeof requestAnimationFrame !== "function") {
        measure();
        return;
      }
      if (roRaf !== null) return;
      roRaf = requestAnimationFrame(() => {
        roRaf = null;
        measure();
      });
    };
    measure();
    window.addEventListener("resize", scheduleMeasure);
    window.addEventListener("scroll", scheduleMeasure, true);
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
        ro = new ResizeObserver(scheduleMeasure);
        for (const el of targets) ro.observe(el);
      }
    }
    return () => {
      if (roRaf !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(roRaf);
      }
      window.removeEventListener("resize", scheduleMeasure);
      window.removeEventListener("scroll", scheduleMeasure, true);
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
          <Gauge size={15} className="usage-head-ic" />
          <span className="truncate">上下文窗口</span>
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
        <div className="usage-hud-grid">
          {usedPct !== null && <ContextGauge pct={usedPct} limit={contextLimit} uid={uid} />}
          <div className="usage-detail-col">
            <div className="usage-context">
              <div className="usage-context-title">
                {usedPct !== null && <b className="mono">{fmtPctClean(usedPct)} 已用</b>}
                <span className="mono">{contextTokens || contextLimit ? contextText : loading ? "读取中…" : "暂无读数"}</span>
              </div>
              {usedPct !== null && (
                <div className="usage-track" role="progressbar" aria-label="上下文占用" aria-valuenow={usedPct}
                  aria-valuetext={`已用 ${fmtPctClean(usedPct)}，剩余 ${fmtPctClean(telemetry.remainPct!)}`}
                  title={`剩余 ${fmtPctClean(telemetry.remainPct!)} · ${fmtTokens(Math.max(0, contextLimit - contextTokens))} tok`}>
                  <span className={pctTone(usedPct)} style={{ width: `${usedPct}%` }} />
                </div>
              )}
            </div>
            <div className="usage-metrics">
              <span className="usage-metric-chip" title={telemetry.speedSource === "events" ? "首字到轮末的输出速度" : "最近一轮输出量 ÷ 从提问到最后一次计量的用时，含工具等待"}>
                <Gauge size={12} className="usage-chip-ic" />{speedLabel} <b className="mono">{tps === null ? "— tok/s" : formatOutputRate(tps)}</b>
              </span>
              {ttftMs !== null && <span className="usage-metric-chip"><Timer size={12} className="usage-chip-ic" />首响 <b className="mono">{fmtLatencyClean(ttftMs)}</b></span>}
              {cacheHitPct !== null && <span className="usage-metric-chip usage-cache-chip"><Zap size={12} className="usage-chip-ic" />缓存
                <span className="usage-cache-bar" aria-hidden="true"><span className="usage-cache-bar-fill" style={{ width: fmtPctClean(cacheHitPct) }} /></span>
                <b className="mono">{fmtPctClean(cacheHitPct)}</b></span>}
            </div>
            {model && <div className="usage-current-model-row">
              <span className="usage-current-label">当前模型</span>
              <span className="usage-current-value">
                <ModelBrandIcon model={model} provider={agent.harness} size={14} />
                <span className="mono" title={model}>{model.split("/").pop()}{effort ? ` (${effort})` : ""}</span>
              </span>
            </div>}
            {report?.authMode === "api_key" ? (
              <div className="usage-api-spend-box" data-testid="usage-api-spend-box">
                <div className="usage-api-spend-head">
                  <span className="usage-api-spend-badge">API 消耗</span>
                  <span className="usage-api-spend-sub">按量计费 · 非 OAuth 订阅</span>
                </div>
                <div className="usage-api-spend-grid mono num">
                  {report.session ? (
                    <div className="usage-api-spend-cell">
                      <span>本会话</span>
                      <b>{fmtUsd(report.session.costUsd, report.session.unpricedSteps, report.session.steps)}</b>
                    </div>
                  ) : null}
                  {report.day24h ? (() => {
                    const d24 = report.day24h.harness ?? report.day24h.total;
                    return (
                      <div className="usage-api-spend-cell">
                        <span>今日</span>
                        <b>{fmtUsd(d24.costUsd, 0, d24.steps)}</b>
                      </div>
                    );
                  })() : null}
                  {report.day7d ? (() => {
                    const d7 = report.day7d.harness ?? report.day7d.total;
                    return (
                      <div className="usage-api-spend-cell">
                        <span>7 天</span>
                        <b>{fmtUsd(d7.costUsd, 0, d7.steps)}</b>
                      </div>
                    );
                  })() : null}
                </div>
              </div>
            ) : active && (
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
                      {active === g && <ModelBrandIcon model={g.title} size={13} />}{g.title}
                    </button>
                  ))}
                </div>
                {alert && (
                  <div className={`usage-alert sev-${alert.severity}`} data-testid="usage-quota-alert-banner" role="status" aria-label={alert.headline} title={alert.headline}>
                    <AlertTriangle size={13} aria-hidden="true" />
                    <span>{hint}</span>
                  </div>
                )}
                <div role="tabpanel" id={`${uid}-panel`} aria-labelledby={`${uid}-${groups.indexOf(active)}`} className="usage-quota-list">
                  {active.bars.map((q, i) => (
                    <div key={i} className="usage-quota-row" title={[q.windowLabel, q.account, q.note, q.pace?.label, q.pace?.projectedExhaustText].filter(Boolean).join(" · ")}>
                      <span className="usage-quota-win">{compactUsageWindowLabel(q.windowLabel)}</span>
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
          </div>
        </div>
        {report?.session && <UsageTotals session={report.session} />}
      </div>
    </section>
  );

  if (usePortal && typeof document !== "undefined") {
    return createPortal(cardNode, document.body);
  }
  return cardNode;
}
