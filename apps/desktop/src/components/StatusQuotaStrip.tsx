import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import { createPortal } from "react-dom";
import { AlertTriangle, ChevronDown, ChevronRight, Gauge, RefreshCw, Settings, X } from "lucide-react";
import { isWindowEffectivelyHidden, subscribeWindowVisibility } from "../lib/energyClock";
import {
  QUOTA_ALERT_THRESHOLD_OPTIONS,
  filterMultiHostQuotasByHost,
  sanitizePlausibleModelId,
  selectContextualStatusQuota,
  selectStatusChipWindows,
  type AggregatedMultiHostQuotas,
  type AggregatedSubscriptionAccount,
  type ContextualStatusQuotaSelection,
  type FocusedQuotaAgentContext,
  type HostQuotaGroupBar,
  type HostQuotaProviderGroup,
  type HostSubscriptionAccountStatus,
  type HostUsageWindow,
  type InlineQuotaTone,
  type MultiHostQuotaInput,
  type QuotaAlertSeverity,
  type StatusChipWindowSummary,
} from "@herdr-pocket/protocol";
import { ModelBrandIcon } from "./ModelBrandIcon";
import { QuotaQuickSwitchSection } from "./QuotaQuickSwitchSection";
import { SpendOverviewPanel, formatSpendUsd } from "./SpendOverviewPanel";
import {
  PocketButton,
  PocketIconButton,
  PocketSelect,
  PocketSwitch,
  overlayStore,
} from "./PocketUI";
import {
  HOST_QUOTAS_POLL_MS,
  fetchMultiHostQuotas,
  getHostQuotasSnapshot,
  getMultiHostQuotasSnapshot,
  quotaAlertPrefsStore,
  setQuotaAlertWarnPct,
  setQuotaAlertsEnabled,
  useMultiHostQuotas,
  type HostQuotaTarget,
  type QuotaAlertWarnPct,
} from "../lib/hostQuotasStore";
import {
  fetchMultiHostUsage,
  useMultiHostUsage,
} from "../lib/hostUsageStore";
import { popL3Surface, pushL3Surface } from "../lib/pageTelemetry";
import { formatResetCountdownText, resolveLiveBarResetCountdown } from "../lib/quotaPresentationHelpers";
import { relTime } from "../lib/store";
import { fmtPctClean, normalizeQuotaWindowLabel } from "../lib/turnTelemetry";
import { openSettingsFrame, shellStore } from "../shell/shellStore";

const useIsomorphicLayoutEffect = typeof document !== "undefined" ? useLayoutEffect : useEffect;

/** One-shot follow-up delay (ms) when initial host.quotas returns empty so cold hostd SWR warms automatically. */
export const COLD_QUOTA_RETRY_DELAY_MS = 4_000;
/** Follow-up read delay (ms) after manual forceRefresh so background SWR probe results land in UI. */
export const MANUAL_REFRESH_FOLLOWUP_MS = 3_500;
/** Shared window event for mutual exclusion between quota popovers (`status-popover` vs `agent-usage-card`). */
export const QUOTA_OVERLAY_OPEN_EVENT = "pocket:quota-overlay-open";

/** Strictly below `.v3-chord-hud` (60) / `.v3-palette` (81) / `.v3-ovis-popover` (80) / `.pk-select-content` (2200), above `.v3-status` (30) & PiP (44). */
const QUOTA_POPOVER_Z_INDEX = 56;
const QUOTA_POPOVER_MARGIN_PX = 12;
const QUOTA_POPOVER_GAP_PX = 8;
const QUOTA_POPOVER_MAX_WIDTH_PX = 420;
const QUOTA_POPOVER_MIN_WIDTH_PX = 280;
const QUOTA_POPOVER_NARROW_MIN_WIDTH_PX = 220;
const QUOTA_POPOVER_MAX_HEIGHT_PX = 540;
const QUOTA_POPOVER_MIN_ABOVE_HEIGHT_PX = 140;
/** Anchors below this Y coordinate are treated as top-edge anchors; bottom-bar anchors stay above `.v3-status` even on ultra-short screens. */
const QUOTA_POPOVER_TOP_EDGE_THRESHOLD_PX = 120;
const QUOTA_POPOVER_ULTRA_SHORT_MIN_HEIGHT_PX = 80;
const QUOTA_STATUS_BAR_FALLBACK_HEIGHT_PX = 28;
const QUOTA_SYNTHETIC_ANCHOR_WIDTH_PX = 120;

const QUOTA_CHIP_ESTIMATED_WIDTH_PX = 152;
const QUOTA_OVERFLOW_PILL_WIDTH_PX = 40;
const QUOTA_CHIP_GAP_PX = 6;
const QUOTA_STRIP_SAFETY_PAD_PX = 4;
/** Strip width threshold (px) below which dual-window chips compact to the tightest single window. */
const QUOTA_CHIP_DUAL_MIN_WIDTH_PX = 200;
/** Strip width threshold (px) below which the secondary host badge collapses first so dual 5h+week numbers never overlap. */
const QUOTA_CHIP_HOST_BADGE_MIN_WIDTH_PX = 256;
const RESIZE_EPSILON_PX = 2;

const BAR_TONE_BAD_BELOW_PCT = 20;
const BAR_TONE_WARN_BELOW_PCT = 50;

const TONE_RANK: Record<InlineQuotaTone, number> = {
  ok: 0,
  warn: 1,
  bad: 2,
};

const ALERT_RANK: Record<QuotaAlertSeverity, number> = {
  warn: 1,
  critical: 2,
  exhausted: 3,
};

export interface QuotaPopoverAnchorRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export interface QuotaPopoverPlacement {
  left: number;
  top?: number;
  bottom?: number;
  width: number;
  maxHeight: number;
}

/**
 * Computes how many provider chips fit cleanly on a single line inside `.v3-quota-strip`
 * without wrapping or overflowing, reserving room for the `+{overflow}` pill when needed.
 * Returns `0` when the container cannot fit even a single chip so the strip renders one compact
 * aggregate `额度 (N)` pill with zero horizontal clipping.
 */
export function computeVisibleQuotaChipCount(containerWidthPx: number, totalCount: number): number {
  if (totalCount <= 0) return 0;
  if (!Number.isFinite(containerWidthPx) || containerWidthPx <= 0) return totalCount;
  const fullNeeded =
    totalCount * QUOTA_CHIP_ESTIMATED_WIDTH_PX +
    Math.max(0, totalCount - 1) * QUOTA_CHIP_GAP_PX +
    QUOTA_STRIP_SAFETY_PAD_PX;
  if (fullNeeded <= containerWidthPx) return totalCount;

  if (totalCount === 1) {
    return containerWidthPx < QUOTA_CHIP_ESTIMATED_WIDTH_PX ? 0 : 1;
  }

  const minForOneChipWithOverflow =
    QUOTA_CHIP_ESTIMATED_WIDTH_PX + QUOTA_CHIP_GAP_PX + QUOTA_OVERFLOW_PILL_WIDTH_PX;
  if (containerWidthPx < minForOneChipWithOverflow) return 0;

  const availForChips =
    containerWidthPx - QUOTA_OVERFLOW_PILL_WIDTH_PX - QUOTA_CHIP_GAP_PX - QUOTA_STRIP_SAFETY_PAD_PX;
  const fit = Math.floor(
    (availForChips + QUOTA_CHIP_GAP_PX) / (QUOTA_CHIP_ESTIMATED_WIDTH_PX + QUOTA_CHIP_GAP_PX),
  );
  return Math.max(0, Math.min(totalCount - 1, fit));
}

function toLiveRect(el: Element | null | undefined): QuotaPopoverAnchorRect | null {
  if (!el || !el.isConnected) return null;
  const r = el.getBoundingClientRect();
  if (!Number.isFinite(r.width) || !Number.isFinite(r.height) || r.width <= 0 || r.height <= 0) {
    return null;
  }
  return {
    left: r.left,
    top: r.top,
    right: r.right,
    bottom: r.bottom,
    width: r.width,
    height: r.height,
  };
}

function escapeCssAttrValue(value: string): string {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
    return CSS.escape(value);
  }
  return value.replace(/["\\]/g, "\\$&");
}

/**
 * Resolves a live, connected, non-zero anchor rect for `QuotaOverviewPopover` so dynamic
 * viewport resizes (unmounting/remounting chips) and sidebar collapses (`Cmd+B`) never anchor
 * to a detached `{0, 0, 0, 0}` element.
 */
export function resolveLiveQuotaAnchorRect(
  stripEl: HTMLElement | null,
  focusedGroupId: string | null,
  anchorEl: HTMLElement | null,
  viewportH?: number,
): QuotaPopoverAnchorRect | null {
  if (stripEl?.isConnected && focusedGroupId && focusedGroupId !== "__overflow__") {
    const chip = stripEl.querySelector(
      `[data-provider="${escapeCssAttrValue(focusedGroupId)}"]`,
    );
    const chipRect = toLiveRect(chip);
    if (chipRect) return chipRect;
  }

  if (stripEl?.isConnected) {
    const fallbackTrigger = stripEl.querySelector(
      '[data-testid="status-quota-overflow"], [data-testid="status-quota-empty"]',
    );
    const triggerRect = toLiveRect(fallbackTrigger?.closest?.("button") ?? fallbackTrigger);
    if (triggerRect) return triggerRect;
  }

  const anchorRect = toLiveRect(anchorEl);
  if (anchorRect) return anchorRect;

  const stripRect = toLiveRect(stripEl);
  if (stripRect) return stripRect;

  if (typeof document !== "undefined") {
    const statusRect = toLiveRect(document.querySelector(".v3-status"));
    if (statusRect) return statusRect;
  }

  const vh =
    typeof viewportH === "number" && Number.isFinite(viewportH) && viewportH > 0
      ? viewportH
      : typeof window !== "undefined"
        ? window.innerHeight
        : 0;
  if (vh <= 0) return null;
  const top = Math.max(QUOTA_POPOVER_MARGIN_PX, vh - QUOTA_STATUS_BAR_FALLBACK_HEIGHT_PX);
  return {
    left: QUOTA_POPOVER_MARGIN_PX,
    top,
    right: QUOTA_POPOVER_MARGIN_PX + QUOTA_SYNTHETIC_ANCHOR_WIDTH_PX,
    bottom: vh,
    width: QUOTA_SYNTHETIC_ANCHOR_WIDTH_PX,
    height: Math.max(1, vh - top),
  };
}

/**
 * Computes viewport-clamped fixed placement for `QuotaOverviewPopover` anchored above the
 * bottom `.v3-status` strip (`top >= 12px`, `left >= 12px`, `right >= 12px`).
 */
export function computeQuotaPopoverPlacement(
  rect: QuotaPopoverAnchorRect,
  viewportW: number,
  viewportH: number,
): QuotaPopoverPlacement {
  const maxAllowedW = Math.max(
    QUOTA_POPOVER_NARROW_MIN_WIDTH_PX,
    viewportW - QUOTA_POPOVER_MARGIN_PX * 2,
  );
  const desiredW = Math.min(
    QUOTA_POPOVER_MAX_WIDTH_PX,
    Math.max(QUOTA_POPOVER_MIN_WIDTH_PX, maxAllowedW),
  );
  const width = Math.min(desiredW, maxAllowedW);
  const maxLeft = Math.max(
    QUOTA_POPOVER_MARGIN_PX,
    viewportW - width - QUOTA_POPOVER_MARGIN_PX,
  );
  const left = Math.max(QUOTA_POPOVER_MARGIN_PX, Math.min(Math.round(rect.left), maxLeft));

  const availAbove = Math.floor(rect.top - QUOTA_POPOVER_GAP_PX - QUOTA_POPOVER_MARGIN_PX);
  if (availAbove >= QUOTA_POPOVER_MIN_ABOVE_HEIGHT_PX) {
    return {
      left,
      bottom: Math.max(
        QUOTA_POPOVER_MARGIN_PX,
        Math.round(viewportH - rect.top + QUOTA_POPOVER_GAP_PX),
      ),
      width,
      maxHeight: Math.min(QUOTA_POPOVER_MAX_HEIGHT_PX, availAbove),
    };
  }
  if (rect.top > QUOTA_POPOVER_TOP_EDGE_THRESHOLD_PX) {
    return {
      left,
      bottom: Math.max(
        QUOTA_POPOVER_MARGIN_PX,
        Math.round(viewportH - rect.top + QUOTA_POPOVER_GAP_PX),
      ),
      width,
      maxHeight: Math.max(QUOTA_POPOVER_ULTRA_SHORT_MIN_HEIGHT_PX, availAbove),
    };
  }
  return {
    left,
    top: QUOTA_POPOVER_MARGIN_PX,
    width,
    maxHeight: Math.max(
      QUOTA_POPOVER_MIN_ABOVE_HEIGHT_PX,
      Math.min(QUOTA_POPOVER_MAX_HEIGHT_PX, viewportH - QUOTA_POPOVER_MARGIN_PX * 2),
    ),
  };
}

const MICRO_RING_VIEWBOX_SIZE = 14;
const MICRO_RING_RENDER_PX = 12;
const MICRO_RING_CENTER = 7;
const MICRO_RING_RADIUS = 5;
const MICRO_RING_STROKE_WIDTH = 2;
const MICRO_RING_EXHAUSTED_INNER_RADIUS = 4;
const MICRO_RING_CIRCUMFERENCE = 2 * Math.PI * MICRO_RING_RADIUS;
const MICRO_RING_MIN_VISIBLE_FRACTION = 0.05;

const HOST_TAG_MAX_CJK_CHARS = 4;
const HOST_TAG_MAX_ASCII_CHARS = 7;
const HOST_TAG_CLIP_CJK_CHARS = 3;
const HOST_TAG_CLIP_ASCII_CHARS = 5;
const CJK_CHAR_RE = /[\u3400-\u9fff\uf900-\ufaff]/;

const ACCOUNT_STATUS_META: Readonly<
  Record<HostSubscriptionAccountStatus, { label: string; toneClass: string }>
> = {
  ok: { label: "正常", toneClass: "status-ok" },
  expired: { label: "已过期", toneClass: "status-bad" },
  needs_cli_upgrade: { label: "需升级 CLI", toneClass: "status-warn" },
  no_quota_api: { label: "无额度接口", toneClass: "status-muted" },
  error: { label: "异常", toneClass: "status-bad" },
};

export interface QuotaMicroRingProps {
  remainPct: number;
  tone: InlineQuotaTone;
  exhausted: boolean;
}

/**
 * Compact 12x12 pure SVG ring gauge for bottom status quota chips.
 * Draws a subtle crimson ring with soft blush interior when exhausted (`remainPct <= 0`).
 */
export const QuotaMicroRing = memo(function QuotaMicroRing({
  remainPct,
  tone,
  exhausted,
}: QuotaMicroRingProps) {
  const clamped = Number.isFinite(remainPct) ? Math.max(0, Math.min(100, remainPct)) : 0;
  const isExhausted = exhausted || clamped <= 0;
  const visibleFraction = isExhausted
    ? 0
    : Math.max(MICRO_RING_MIN_VISIBLE_FRACTION, clamped / 100);
  const dashOffset = MICRO_RING_CIRCUMFERENCE * (1 - visibleFraction);

  return (
    <svg
      className={`v3-quota-micro-ring tone-${tone}${isExhausted ? " is-exhausted" : ""}`}
      width={MICRO_RING_RENDER_PX}
      height={MICRO_RING_RENDER_PX}
      viewBox={`0 0 ${MICRO_RING_VIEWBOX_SIZE} ${MICRO_RING_VIEWBOX_SIZE}`}
      aria-hidden="true"
    >
      {isExhausted ? (
        <>
          <circle
            cx={MICRO_RING_CENTER}
            cy={MICRO_RING_CENTER}
            r={MICRO_RING_EXHAUSTED_INNER_RADIUS}
            className="v3-quota-ring-exhausted-fill"
          />
          <circle
            cx={MICRO_RING_CENTER}
            cy={MICRO_RING_CENTER}
            r={MICRO_RING_RADIUS}
            fill="none"
            strokeWidth={MICRO_RING_STROKE_WIDTH}
            className="v3-quota-ring-exhausted-stroke"
          />
        </>
      ) : (
        <>
          <circle
            cx={MICRO_RING_CENTER}
            cy={MICRO_RING_CENTER}
            r={MICRO_RING_RADIUS}
            fill="none"
            strokeWidth={MICRO_RING_STROKE_WIDTH}
            className="v3-quota-ring-track"
          />
          <circle
            cx={MICRO_RING_CENTER}
            cy={MICRO_RING_CENTER}
            r={MICRO_RING_RADIUS}
            fill="none"
            strokeWidth={MICRO_RING_STROKE_WIDTH}
            strokeLinecap="round"
            strokeDasharray={MICRO_RING_CIRCUMFERENCE}
            strokeDashoffset={dashOffset}
            transform={`rotate(-90 ${MICRO_RING_CENTER} ${MICRO_RING_CENTER})`}
            className={`v3-quota-ring-arc tone-${tone}`}
          />
        </>
      )}
    </svg>
  );
});

function clipCompactHostSegment(text: string): string {
  const clean = text.trim();
  if (!clean) return "";
  const hasCjk = CJK_CHAR_RE.test(clean);
  if (hasCjk) {
    return clean.length <= HOST_TAG_MAX_CJK_CHARS
      ? clean
      : `${clean.slice(0, HOST_TAG_CLIP_CJK_CHARS)}…`;
  }
  return clean.length <= HOST_TAG_MAX_ASCII_CHARS
    ? clean
    : `${clean.slice(0, HOST_TAG_CLIP_ASCII_CHARS)}…`;
}

/**
 * Formats a compact 4-7 char host badge label for multi-host status chips (full host names stay
 * in the chip's native `title` tooltip).
 */
export function compactHostTag(rawName: string): string {
  const cleaned = rawName.trim().replace(/\.(?:local|lan)$/i, "");
  if (!cleaned) return "";
  const possessiveIdx = cleaned.indexOf("的");
  if (possessiveIdx > 0) {
    const prefix = cleaned.slice(0, possessiveIdx).trim();
    const suffix = cleaned.slice(possessiveIdx + 1).trim();
    if (prefix && CJK_CHAR_RE.test(prefix) && prefix.length <= HOST_TAG_MAX_CJK_CHARS) {
      return prefix;
    }
    if (suffix) {
      return clipCompactHostSegment(suffix);
    }
  }
  return clipCompactHostSegment(cleaned);
}

function resolveWorstQuotaStatus(groups: readonly HostQuotaProviderGroup[]): {
  worstTone: InlineQuotaTone;
  worstAlert: QuotaAlertSeverity | null;
} {
  let worstTone: InlineQuotaTone = "ok";
  let worstAlert: QuotaAlertSeverity | null = null;
  for (const g of groups) {
    if (TONE_RANK[g.tone] > TONE_RANK[worstTone]) {
      worstTone = g.tone;
    }
    if (g.alertSeverity && (!worstAlert || ALERT_RANK[g.alertSeverity] > ALERT_RANK[worstAlert])) {
      worstAlert = g.alertSeverity;
    }
  }
  return { worstTone, worstAlert };
}

function formatOverviewWindowLabel(rawLabel: string): string {
  const clean = rawLabel.trim();
  if (!clean) return "窗口";
  if (clean.includes("·")) return clean;
  return normalizeQuotaWindowLabel(clean);
}

function resolveBarTone(bar: HostQuotaGroupBar): "ok" | "warn" | "bad" {
  if (
    bar.alertSeverity === "exhausted" ||
    bar.alertSeverity === "critical" ||
    bar.remainPct < BAR_TONE_BAD_BELOW_PCT
  ) {
    return "bad";
  }
  if (bar.alertSeverity === "warn" || bar.remainPct < BAR_TONE_WARN_BELOW_PCT) {
    return "warn";
  }
  return "ok";
}

function resolveStatusChipWindowSegmentStyle(
  tone: InlineQuotaTone,
  isolatedSegmentTint: boolean,
): CSSProperties | undefined {
  if (!isolatedSegmentTint) return undefined;
  if (tone === "bad") {
    return {
      color: "var(--blush-text)",
      backgroundColor: "color-mix(in srgb, var(--blush-soft) 84%, transparent)",
      padding: "0 5px",
      height: "16px",
      borderRadius: "var(--r-pill)",
    };
  }
  if (tone === "warn") {
    return {
      color: "var(--warn-text)",
      backgroundColor: "color-mix(in srgb, var(--warn-soft) 84%, transparent)",
      padding: "0 5px",
      height: "16px",
      borderRadius: "var(--r-pill)",
    };
  }
  return {
    color: "var(--ink)",
    backgroundColor: "transparent",
  };
}

function resolveStatusChipWindowTagStyle(
  tone: InlineQuotaTone,
  isolatedSegmentTint: boolean,
): CSSProperties | undefined {
  if (!isolatedSegmentTint) return undefined;
  if (tone === "bad") return { color: "var(--blush-text)" };
  if (tone === "warn") return { color: "var(--warn-text)" };
  return { color: "var(--muted)" };
}

function resolveStatusChipWindowPctStyle(
  tone: InlineQuotaTone,
  isolatedSegmentTint: boolean,
): CSSProperties | undefined {
  if (!isolatedSegmentTint) return undefined;
  if (tone === "bad") return { color: "var(--blush-text)" };
  if (tone === "warn") return { color: "var(--warn-text)" };
  return { color: "var(--ink)" };
}

function resolveAlertIconStyle(
  severity: QuotaAlertSeverity | null,
  isolatedSegmentTint: boolean,
): CSSProperties | undefined {
  if (!isolatedSegmentTint || !severity) return undefined;
  return {
    color: severity === "warn" ? "var(--warn-text)" : "var(--blush-text)",
  };
}

function isAttentionAccountStatus(status: HostSubscriptionAccountStatus): boolean {
  return status === "expired" || status === "needs_cli_upgrade" || status === "error";
}

const ACCOUNT_CHIP_SHORT_LABELS: Readonly<Record<string, string>> = {
  google: "Gemini",
  claude: "Claude",
  openai: "Codex",
  copilot: "Copilot",
  deepseek: "DeepSeek",
  qwen: "Qwen",
  kimi: "Kimi",
  minimax: "MiniMax",
  zhipu: "Zhipu",
  mimo: "MiMo",
  grok: "Grok",
  openrouter: "OpenRouter",
  opencode: "OpenCode",
  cursor: "Cursor",
};

function resolveAccountChipShortLabel(acc: AggregatedSubscriptionAccount): string {
  const src = (acc.source ?? "").trim().toLowerCase();
  const prov = (acc.provider ?? "").trim().toLowerCase();
  if (src === "agy" || src === "antigravity" || prov.includes("antigravity")) {
    return "AGY";
  }
  if (acc.providerKey && Object.hasOwn(ACCOUNT_CHIP_SHORT_LABELS, acc.providerKey)) {
    return ACCOUNT_CHIP_SHORT_LABELS[acc.providerKey]!;
  }
  return acc.providerTitle;
}

function resolveAccountChipStatusText(acc: AggregatedSubscriptionAccount): string {
  if (acc.status === "needs_cli_upgrade") return "需升级";
  if (acc.status === "expired") return "已过期";
  if (acc.status === "error") return "异常";
  if (acc.balanceText) return acc.balanceText;
  return "已登记";
}

function resolveAccountChipTone(acc: AggregatedSubscriptionAccount): InlineQuotaTone {
  if (acc.status === "expired" || acc.status === "error") return "bad";
  if (acc.status === "needs_cli_upgrade") return "warn";
  return "ok";
}

function resolveWorstAccountsTone(
  accounts: readonly AggregatedSubscriptionAccount[],
): InlineQuotaTone {
  let worst: InlineQuotaTone = "ok";
  for (const acc of accounts) {
    const tone = resolveAccountChipTone(acc);
    if (TONE_RANK[tone] > TONE_RANK[worst]) {
      worst = tone;
    }
  }
  return worst;
}

function isAgyGroup(group: HostQuotaProviderGroup): boolean {
  const idLow = (group.id ?? "").trim().toLowerCase();
  const sourceLow = (group.source ?? "").trim().toLowerCase();
  return (
    idLow === "agy" ||
    idLow.startsWith("agy:") ||
    sourceLow === "agy" ||
    sourceLow === "antigravity"
  );
}

function findMatchingContextualGroupId(
  filteredGroups: readonly HostQuotaProviderGroup[],
  target: HostQuotaProviderGroup | null,
  selectedHostId: string,
  selectedHostName: string,
): string | null {
  if (!target || filteredGroups.length === 0) return null;
  if (selectedHostId === "all") {
    return filteredGroups.some((g) => g.id === target.id) ? target.id : null;
  }
  const targetOnSelectedHost =
    target.hostId === selectedHostId ||
    target.bars.some((b) => b.hostId === selectedHostId) ||
    (selectedHostName !== "" && (target.hostNames?.includes(selectedHostName) ?? false));
  if (!targetOnSelectedHost) return null;

  const exact = filteredGroups.find((g) => g.id === target.id);
  if (exact) return exact.id;

  const targetIsAgy = isAgyGroup(target);
  const targetAcct = (target.account ?? "").trim().toLowerCase();
  const byAccount = filteredGroups.find(
    (g) =>
      isAgyGroup(g) === targetIsAgy &&
      g.providerKey === target.providerKey &&
      targetAcct !== "" &&
      (g.account ?? "").trim().toLowerCase() === targetAcct,
  );
  if (byAccount) return byAccount.id;

  const byProvider = filteredGroups.find(
    (g) => isAgyGroup(g) === targetIsAgy && g.providerKey === target.providerKey,
  );
  return byProvider?.id ?? null;
}

function findMatchingContextualAccountIndex(
  accounts: readonly AggregatedSubscriptionAccount[],
  target: AggregatedSubscriptionAccount | null,
): number {
  if (!target || accounts.length === 0) return -1;
  const exactIdx = accounts.findIndex(
    (acc) =>
      acc.id === target.id &&
      acc.source === target.source &&
      acc.providerKey === target.providerKey &&
      (acc.account ?? "") === (target.account ?? ""),
  );
  if (exactIdx >= 0) return exactIdx;
  return accounts.findIndex(
    (acc) =>
      acc.source === target.source &&
      acc.providerKey === target.providerKey &&
      (acc.account ?? "") === (target.account ?? ""),
  );
}

const THRESHOLD_SELECT_OPTIONS = QUOTA_ALERT_THRESHOLD_OPTIONS.map((pct) => ({
  value: String(pct),
  label: `剩 ${pct}%`,
}));

interface QuotaOverviewPopoverProps {
  hosts: readonly HostQuotaTarget[];
  multiHostInputs: readonly MultiHostQuotaInput[];
  aggregated: AggregatedMultiHostQuotas;
  selection: ContextualStatusQuotaSelection;
  anchorEl: HTMLElement | null;
  stripEl: HTMLElement | null;
  stripWidth: number;
  groupCount: number;
  updatedAt: number;
  loading: boolean;
  alertsEnabled: boolean;
  warnRemainingPct: QuotaAlertWarnPct;
  focusedGroupId: string | null;
  initialTab?: "quotas" | "spend";
  fallbackSpendUsd?: number;
  onClose: () => void;
}

function resolveSpendChipLabel(harness?: string, model?: string): string {
  const h = (harness ?? "").trim().toLowerCase();
  if (h === "dsh" || h === "dsh-tui" || h === "dst" || h.includes("deepseek")) return "DeepSeek";
  if (h === "claude" || h === "claude-code") return "Claude";
  if (h === "codex") return "Codex";
  if (h === "antigravity" || h === "agy") return "AGY";
  if (h === "omp") return "OMP";
  if (h === "gemini") return "Gemini";
  if (h === "kimi") return "Kimi";
  if (h === "qwen") return "Qwen";
  if (model) {
    const leaf = model.split("/").pop()?.split(/[-:]/)[0];
    if (leaf) return leaf.slice(0, 10);
  }
  return h ? h.slice(0, 10) : "花费";
}

function QuotaOverviewPopover({
  hosts,
  multiHostInputs,
  aggregated,
  selection,
  anchorEl,
  stripEl,
  stripWidth,
  groupCount,
  updatedAt,
  loading,
  alertsEnabled,
  warnRemainingPct,
  focusedGroupId,
  initialTab = "quotas",
  fallbackSpendUsd = 0,
  onClose,
}: QuotaOverviewPopoverProps) {
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const followupTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [activeTab, setActiveTab] = useState<"quotas" | "spend">(initialTab);
  const [usageWindow, setUsageWindow] = useState<HostUsageWindow>("7d");
  const [selectedHostId, setSelectedHostId] = useState<string>("all");
  const [accountsExpandedOverride, setAccountsExpandedOverride] = useState<boolean | null>(null);
  const [countdownNowMs, setCountdownNowMs] = useState<number>(() => Date.now());
  useEffect(() => { const id = setInterval(() => { if (typeof document === "undefined" || !document.hidden) setCountdownNowMs(Date.now()); }, 30_000); return () => clearInterval(id); }, []);

  const effectiveSelectedHostId =
    selectedHostId === "all" || hosts.some((h) => h.id === selectedHostId)
      ? selectedHostId
      : "all";

  const usageHosts = useMemo(
    () =>
      effectiveSelectedHostId === "all"
        ? hosts
        : hosts.filter((h) => h.id === effectiveSelectedHostId),
    [effectiveSelectedHostId, hosts],
  );
  const aggregatedUsage = useMultiHostUsage(usageHosts, usageWindow);

  useEffect(() => {
    if (activeTab !== "spend" || hosts.length === 0) return;
    void fetchMultiHostUsage(hosts, usageWindow);
  }, [activeTab, hosts, usageWindow]);

  const filtered = useMemo<AggregatedMultiHostQuotas>(() => {
    if (effectiveSelectedHostId === "all") return aggregated;
    return filterMultiHostQuotasByHost(multiHostInputs, effectiveSelectedHostId, {
      warnRemainingPct,
    });
  }, [aggregated, effectiveSelectedHostId, multiHostInputs, warnRemainingPct]);

  const effectiveSelectedHostName = useMemo(() => {
    if (effectiveSelectedHostId === "all") return "";
    const match = hosts.find((h) => h.id === effectiveSelectedHostId);
    return match?.name || match?.id || "";
  }, [effectiveSelectedHostId, hosts]);

  const matchedContextualGroupId = useMemo(
    () =>
      selection.matchedWindow && selection.primaryGroup
        ? findMatchingContextualGroupId(
            filtered.groups,
            selection.primaryGroup,
            effectiveSelectedHostId,
            effectiveSelectedHostName,
          )
        : null,
    [
      effectiveSelectedHostId,
      effectiveSelectedHostName,
      filtered.groups,
      selection.matchedWindow,
      selection.primaryGroup,
    ],
  );

  const orderedGroups = useMemo(() => {
    if (!matchedContextualGroupId) return filtered.groups;
    const idx = filtered.groups.findIndex((g) => g.id === matchedContextualGroupId);
    if (idx <= 0) return filtered.groups;
    return [
      filtered.groups[idx]!,
      ...filtered.groups.slice(0, idx),
      ...filtered.groups.slice(idx + 1),
    ];
  }, [filtered.groups, matchedContextualGroupId]);

  const matchedContextualAccountIdx = useMemo(
    () =>
      selection.matchedWindow && !selection.primaryGroup && selection.primaryAccount
        ? findMatchingContextualAccountIndex(filtered.accounts, selection.primaryAccount)
        : -1,
    [
      filtered.accounts,
      selection.matchedWindow,
      selection.primaryAccount,
      selection.primaryGroup,
    ],
  );

  const orderedAccounts = useMemo(() => {
    if (matchedContextualAccountIdx <= 0) return filtered.accounts;
    return [
      filtered.accounts[matchedContextualAccountIdx]!,
      ...filtered.accounts.slice(0, matchedContextualAccountIdx),
      ...filtered.accounts.slice(matchedContextualAccountIdx + 1),
    ];
  }, [filtered.accounts, matchedContextualAccountIdx]);

  const primarySelectionAnchorKey =
    selection.primaryGroup?.id ?? selection.primaryAccount?.providerKey ?? null;

  const measurePlacement = useCallback((): QuotaPopoverPlacement | null => {
    if (typeof window === "undefined") return null;
    const rect = resolveLiveQuotaAnchorRect(
      stripEl,
      focusedGroupId,
      anchorEl,
      window.innerHeight,
    );
    if (!rect) return null;
    return computeQuotaPopoverPlacement(rect, window.innerWidth, window.innerHeight);
  }, [anchorEl, focusedGroupId, stripEl]);

  const [placement, setPlacement] = useState<QuotaPopoverPlacement | null>(() => measurePlacement());

  useIsomorphicLayoutEffect(() => {
    const update = () => {
      const next = measurePlacement();
      setPlacement((prev) => {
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
    update();
    if (typeof window === "undefined") return;

    let rafId: number | null = null;
    const scheduleUpdate = () => {
      update();
      if (typeof requestAnimationFrame === "function") {
        if (rafId !== null) cancelAnimationFrame(rafId);
        rafId = requestAnimationFrame(() => {
          rafId = null;
          update();
        });
      }
    };

    if (typeof requestAnimationFrame === "function") {
      rafId = requestAnimationFrame(() => {
        rafId = null;
        update();
      });
    }

    window.addEventListener("resize", scheduleUpdate);
    window.addEventListener("scroll", update, true);

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(scheduleUpdate);
      if (stripEl) ro.observe(stripEl);
      const statusEl = stripEl?.closest(".v3-status") ?? null;
      if (statusEl && statusEl !== stripEl) {
        ro.observe(statusEl);
      }
    }

    return () => {
      if (rafId !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafId);
      }
      window.removeEventListener("resize", scheduleUpdate);
      window.removeEventListener("scroll", update, true);
      ro?.disconnect();
    };
  }, [measurePlacement, stripEl, stripWidth, focusedGroupId, groupCount, primarySelectionAnchorKey]);

  useEffect(() => {
    overlayStore.set((p) => ({ open: p.open + 1 }));
    pushL3Surface("popover:quota-overview");
    return () => {
      popL3Surface("popover:quota-overview");
      overlayStore.set((p) => ({ open: Math.max(0, p.open - 1) }));
    };
  }, []);

  useEffect(() => {
    return () => {
      if (followupTimerRef.current !== null) {
        clearTimeout(followupTimerRef.current);
        followupTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (popoverRef.current?.contains(target)) return;
      if (
        target instanceof Element &&
        (target.closest(".v3-quota-strip") ||
          target.closest("[data-radix-popper-content-wrapper]") ||
          target.closest(".pk-select-content"))
      ) {
        return;
      }
      onClose();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (typeof document !== "undefined" && document.querySelector("[data-radix-popper-content-wrapper]")) {
        return;
      }
      onClose();
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [onClose]);

  const handleManualRefresh = useCallback(() => {
    if (hosts.length === 0) return;
    setRefreshing(true);
    if (followupTimerRef.current !== null) {
      clearTimeout(followupTimerRef.current);
      followupTimerRef.current = null;
    }
    void Promise.all([
      fetchMultiHostQuotas(hosts, { forceRefresh: true }),
      activeTab === "spend" ? fetchMultiHostUsage(hosts, usageWindow, { forceRefresh: true }) : Promise.resolve(),
    ]).finally(() => {
      setRefreshing(false);
    });
    followupTimerRef.current = setTimeout(() => {
      followupTimerRef.current = null;
      if (typeof document !== "undefined" && document.hidden) return;
      void fetchMultiHostQuotas(hosts);
    }, MANUAL_REFRESH_FOLLOWUP_MS);
  }, [hosts]);

  const handleOpenSettings = useCallback(() => {
    onClose();
    openSettingsFrame("quotas");
  }, [onClose]);

  if (typeof document === "undefined" || !placement) return null;

  const isMultiHost = hosts.length > 1;
  const groups = orderedGroups;
  const alerts = filtered.alerts;
  const accounts = orderedAccounts;
  const hasContextualAccount = matchedContextualAccountIdx >= 0;
  const displayUpdatedAt = filtered.updatedAt > 0 ? filtered.updatedAt : updatedAt;
  const topAlert = alerts[0] ?? null;
  const topPaceHint = topAlert?.pace?.projectedExhaustText || topAlert?.pace?.label || "";
  const accountsExpanded =
    accountsExpandedOverride ??
    (hasContextualAccount || (filtered.bars.length === 0 && accounts.length > 0));
  const attentionAccountCount = accounts.reduce(
    (sum, acc) => sum + (isAttentionAccountStatus(acc.status) ? 1 : 0),
    0,
  );

  const popoverStyle: CSSProperties = {
    position: "fixed",
    zIndex: QUOTA_POPOVER_Z_INDEX,
    left: placement.left,
    width: placement.width,
    maxHeight: placement.maxHeight,
    ...(placement.top !== undefined
      ? { top: placement.top, bottom: "auto" }
      : { top: "auto", bottom: placement.bottom }),
  };

  return createPortal(
    <div
      ref={popoverRef}
      className="qov-popover"
      role="dialog"
      aria-label="OAuth 订阅额度"
      data-testid="quota-overview-popover"
      style={popoverStyle}
    >
      <div className="qov-head">
        <div className="qov-head-top">
          <div className="qov-head-title">
            <div className="qov-mode-tabs" role="tablist" aria-label="额度与花费切换">
              <button
                type="button"
                role="tab"
                data-testid="qov-tab-quotas"
                aria-selected={activeTab === "quotas"}
                className={`qov-mode-tab${activeTab === "quotas" ? " is-active" : ""}`}
                onClick={() => setActiveTab("quotas")}
              >
                <span>订阅</span>
              </button>
              <button
                type="button"
                role="tab"
                data-testid="qov-tab-spend"
                aria-selected={activeTab === "spend"}
                className={`qov-mode-tab${activeTab === "spend" ? " is-active" : ""}`}
                onClick={() => setActiveTab("spend")}
              >
                <span>花费</span>
              </button>
            </div>
            {activeTab === "quotas" && (displayUpdatedAt > 0 || groups.some((g) => g.stale) || accounts.some((a) => Boolean((a as { stale?: boolean }).stale))) ? (() => {
              const hasStale = groups.some((g) => g.stale) || accounts.some((a) => Boolean((a as { stale?: boolean }).stale));
              return (
                <span
                  className={`qov-head-time${hasStale ? " is-stale" : ""}`}
                  data-testid="qov-updated-at"
                  data-stale={hasStale ? "true" : undefined}
                  title={hasStale ? "最近刷新未返回新数据，当前展示上次成功读取的缓存值" : undefined}
                >
                  {hasStale ? "上次成功读取（缓存）" : relTime(displayUpdatedAt)}
                </span>
              );
            })() : null}
          </div>
          <div className="qov-head-actions">
            <PocketIconButton
              size="sm"
              data-testid="quota-popover-open-settings"
              tooltip="订阅与额度设置"
              aria-label="打开订阅与额度设置"
              onClick={handleOpenSettings}
            >
              <Settings size={13} />
            </PocketIconButton>
            <PocketIconButton
              size="sm"
              aria-label="刷新 OAuth 额度"
              title="强制刷新"
              disabled={hosts.length === 0 || refreshing || loading}
              onClick={handleManualRefresh}
            >
              <RefreshCw size={13} className={refreshing || loading ? "spin" : ""} />
            </PocketIconButton>
            <PocketIconButton size="sm" aria-label="关闭额度总览" title="关闭" onClick={onClose}>
              <X size={13} />
            </PocketIconButton>
          </div>
        </div>

        {isMultiHost ? (
          <div
            className="qov-host-filters"
            role="group"
            aria-label="按设备筛选订阅额度"
            data-testid="qov-host-filters"
          >
            <button
              type="button"
              className={`qov-host-pill${effectiveSelectedHostId === "all" ? " is-active" : ""}`}
              data-testid="qov-host-pill-all"
              aria-pressed={effectiveSelectedHostId === "all"}
              onClick={() => setSelectedHostId("all")}
            >
              全部
            </button>
            {hosts.map((h) => (
              <button
                key={h.id}
                type="button"
                className={`qov-host-pill${effectiveSelectedHostId === h.id ? " is-active" : ""}`}
                data-testid={`qov-host-pill-${h.id}`}
                data-host-id={h.id}
                aria-pressed={effectiveSelectedHostId === h.id}
                title={h.name || h.id}
                onClick={() => setSelectedHostId(h.id)}
              >
                <span className="truncate">{h.name || h.id}</span>
              </button>
            ))}
          </div>
        ) : null}

        {activeTab === "quotas" ? (
          <div className="qov-prefs-row">
            <div className="qov-pref-switch">
              <PocketSwitch
                checked={alertsEnabled}
                onCheckedChange={setQuotaAlertsEnabled}
                label="低额度提醒"
              />
              <span className="qov-pref-label">提醒</span>
            </div>
            <div className="qov-pref-select">
              <span className="qov-pref-label">阈值</span>
              <PocketSelect
                size="sm"
                ariaLabel="预警阈值"
                value={String(warnRemainingPct)}
                options={THRESHOLD_SELECT_OPTIONS}
                onValueChange={(v) => setQuotaAlertWarnPct(Number(v) as QuotaAlertWarnPct)}
              />
            </div>
          </div>
        ) : null}
      </div>

      <div className="qov-body">
        {activeTab === "spend" ? (
          <SpendOverviewPanel
            usage={aggregatedUsage}
            window={usageWindow}
            onWindowChange={setUsageWindow}
            fallbackCostUsd={fallbackSpendUsd}
            compact
          />
        ) : (
          <>
        {topAlert ? (
          <button
            type="button"
            className={`quota-alert-banner is-compact sev-${topAlert.severity}`}
            data-testid="qov-alert-banner"
            role="status"
            title={[topAlert.headline, topPaceHint].filter(Boolean).join(" · ")}
            onClick={() => {
              const card = popoverRef.current?.querySelector<HTMLElement>(
                `[data-provider="${escapeCssAttrValue(topAlert.providerKey)}"]`,
              );
              card?.scrollIntoView({ behavior: "smooth", block: "nearest" });
            }}
          >
            <AlertTriangle size={12} className="quota-alert-ic" aria-hidden="true" />
            <span className="quota-alert-headline truncate">{topAlert.headline}</span>
            {topPaceHint ? <span className="quota-alert-pace mono truncate">{topPaceHint}</span> : null}
            {alerts.length > 1 ? (
              <span className="quota-alert-more mono">+{alerts.length - 1}</span>
            ) : null}
          </button>
        ) : null}

        {groups.length === 0 && accounts.length === 0 ? (
          <div className="qov-empty" data-testid="qov-empty-state">
            <Gauge size={22} className="qov-empty-ic" aria-hidden="true" />
            <div className="qov-empty-title">暂未检测到 OAuth 订阅额度</div>
            <div className="qov-empty-desc">
              {effectiveSelectedHostId === "all"
                ? "当前在线设备尚未读取到 Claude、Codex、Antigravity、Gemini 或 OMP/Pi 的 OAuth 额度快照。完成对应 CLI 登录或点击下方刷新即可检测。"
                : "该设备暂未读取到 OAuth 额度快照。可切换其他设备或点击下方刷新重新检测。"}
            </div>
            <PocketButton
              size="sm"
              variant="soft"
              disabled={hosts.length === 0 || refreshing || loading}
              onClick={handleManualRefresh}
            >
              <RefreshCw size={12} className={refreshing || loading ? "spin" : ""} />
              <span>立即刷新</span>
            </PocketButton>
          </div>
        ) : (
          <>
            {groups.length > 0 ? (
              <div className="qov-cards">
                {groups.map((group) => {
                  const isContextualCard =
                    matchedContextualGroupId !== null && group.id === matchedContextualGroupId;
                  return (
                    <section
                      key={group.id}
                      className={`qov-card${group.alertSeverity ? ` alert-${group.alertSeverity}` : ""}${focusedGroupId === group.id ? " is-focused" : ""}${isContextualCard ? " is-contextual" : ""}`}
                      data-testid="qov-provider-card"
                      data-provider={group.id}
                      data-contextual={isContextualCard ? "true" : undefined}
                    >
                      <div className="qov-card-head is-structured">
                        <div className="qov-card-head-top">
                          <div className="qov-card-brand">
                            <ModelBrandIcon
                              provider={group.brandProvider === "codex" ? "openai" : group.brandProvider}
                              label={group.title}
                              size={15}
                            />
                            <span className="qov-card-title truncate">{group.title}</span>
                            {isContextualCard ? (
                              <span className="qov-current-badge">当前窗口</span>
                            ) : null}
                            {group.stale ? (
                              <span
                                className="qov-source-pill mono"
                                data-testid="qov-stale-badge"
                                title="最近刷新失败，当前保留上次成功读取的缓存值"
                              >
                                缓存
                              </span>
                            ) : null}
                          </div>
                          {group.source ? (
                            <span className="qov-source-pill mono">{group.source}</span>
                          ) : null}
                        </div>
                        {(isMultiHost && group.hostNames && group.hostNames.length > 0) || group.account ? (
                          <div className="qov-card-badges">
                            {isMultiHost && group.hostNames && group.hostNames.length > 0 ? (
                              <span
                                className="qov-host-pill-mini truncate"
                                title={group.hostNames.join(" · ")}
                              >
                                {group.hostNames.join(" · ")}
                              </span>
                            ) : null}
                            {group.account ? (
                              <span className="qov-meta-pill mono truncate" title={group.account}>
                                {group.account}
                              </span>
                            ) : null}
                          </div>
                        ) : null}
                      </div>

                      <div className="qov-bar-list">
                        {group.bars.map((bar, idx) => {
                          const barTone = resolveBarTone(bar);
                          const winLabel = formatOverviewWindowLabel(bar.label);
                          const resetLabel = resolveLiveBarResetCountdown(bar, countdownNowMs);
                          const remainFillWidth = bar.remainPct > 0 ? Math.max(2, Math.min(100, bar.remainPct)) : 0;
                          const paceRemainPct = bar.pace
                            ? Math.max(0, Math.min(100, 100 - bar.pace.elapsedPct))
                            : null;
                          return (
                            <div key={`${group.id}-${bar.label}-${idx}`} className="qov-bar-item">
                              <div className="qov-bar-top">
                                <span className="qov-bar-win truncate">{winLabel}</span>
                                <span className="qov-bar-top-right mono num">
                                  <span className={`qov-bar-remain tone-${barTone}`}>
                                    剩 {bar.remainText}
                                  </span>
                                  {resetLabel ? <span className="qov-bar-reset">· {resetLabel}</span> : null}
                                </span>
                              </div>

                              <div
                                className="qov-bar-track"
                                title={
                                  bar.pace
                                    ? `剩余 ${bar.remainText}（已用 ${fmtPctClean(bar.usedPct)}）· 窗口剩余时间 ${fmtPctClean(paceRemainPct ?? 0)} · ${bar.pace.label}`
                                    : `剩余 ${bar.remainText}（已用 ${fmtPctClean(bar.usedPct)}）`
                                }
                              >
                                <div className="qov-bar-fill-clip">
                                  <span
                                    className={`qov-bar-fill tone-${barTone}`}
                                    style={{ width: `${remainFillWidth}%` }}
                                  />
                                </div>
                                {bar.pace && paceRemainPct !== null ? (
                                  <span
                                    className={`qov-pace-tick status-${bar.pace.status}`}
                                    style={{ left: `${paceRemainPct}%` }}
                                    aria-hidden="true"
                                  />
                                ) : null}
                              </div>

                              <div className="qov-bar-foot">
                                <span className="qov-bar-used mono num">
                                  已用 {fmtPctClean(bar.usedPct)}
                                  {bar.stale ? " · 上次成功读取" : ""}
                                  {bar.note ? ` · ${bar.note}` : ""}
                                </span>
                                {bar.pace ? (
                                  <span className="qov-pace-group">
                                    <span className={`qov-pace-badge status-${bar.pace.status} mono`}>
                                      {bar.pace.label}
                                    </span>
                                    {bar.pace.projectedExhaustText ? (
                                      <span className="qov-pace-proj mono">
                                        {bar.pace.projectedExhaustText}
                                      </span>
                                    ) : null}
                                  </span>
                                ) : null}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                      <QuotaQuickSwitchSection group={group} hosts={hosts} selectedHostId={effectiveSelectedHostId} countdownNowMs={countdownNowMs} />
                    </section>
                  );
                })}
              </div>
            ) : (
              <div className="qov-empty-inline">
                <span>当前筛选范围暂无实时进度条，以下为已登记的订阅账号。</span>
              </div>
            )}

            {accounts.length > 0 ? (
              <section className="qov-accounts-section" aria-label="已登记订阅账号">
                <button
                  type="button"
                  className="qov-accounts-toggle"
                  data-testid="quota-popover-accounts-toggle"
                  aria-expanded={accountsExpanded}
                  onClick={() => setAccountsExpandedOverride(!accountsExpanded)}
                >
                  <span className="qov-accounts-toggle-left">
                    {accountsExpanded ? (
                      <ChevronDown size={13} aria-hidden="true" />
                    ) : (
                      <ChevronRight size={13} aria-hidden="true" />
                    )}
                    <span className="truncate">已登记订阅账号（{accounts.length}）</span>
                  </span>
                  {attentionAccountCount > 0 ? (
                    <span className="qov-accounts-warn-badge mono">
                      {attentionAccountCount} 项需关注
                    </span>
                  ) : null}
                </button>

                {accountsExpanded ? (
                  <div className="qov-accounts-list" data-testid="qov-accounts-list">
                    {accounts.map((acc, accIdx) => {
                      const statusMeta = ACCOUNT_STATUS_META[acc.status];
                      const isContextualAccount = hasContextualAccount && accIdx === 0;
                      return (
                        <div
                          key={`${acc.id}-${acc.source}-${acc.hostIds.join(",")}`}
                          className={`qov-account-row${isContextualAccount ? " is-contextual" : ""}`}
                          data-testid="qov-account-row"
                          data-contextual={isContextualAccount ? "true" : undefined}
                        >
                          <div className="qov-account-top">
                            <div className="qov-account-brand">
                              <ModelBrandIcon
                                provider={acc.brandProvider}
                                label={acc.providerTitle}
                                size={14}
                              />
                              <span className="qov-account-title truncate">{acc.providerTitle}</span>
                              {isContextualAccount ? (
                                <span className="qov-current-badge">当前窗口</span>
                              ) : null}
                              {acc.plan ? (
                                <span className="qov-account-plan mono">{acc.plan}</span>
                              ) : null}
                            </div>
                            <span className={`qov-account-status ${statusMeta.toneClass}`}>
                              {statusMeta.label}
                            </span>
                          </div>

                          {acc.account || acc.balanceText || (isMultiHost && acc.hostNames.length > 0) ? (
                            <div className="qov-account-meta">
                              {acc.account ? (
                                <span className="qov-meta-pill mono truncate" title={acc.account}>
                                  {acc.account}
                                </span>
                              ) : null}
                              {acc.balanceText ? (
                                <span className="qov-account-balance mono">{acc.balanceText}</span>
                              ) : null}
                              {isMultiHost && acc.hostNames.length > 0 ? (
                                <span
                                  className="qov-host-pill-mini truncate"
                                  title={acc.hostNames.join(" · ")}
                                >
                                  {acc.hostNames.join(" · ")}
                                </span>
                              ) : null}
                            </div>
                          ) : null}

                          {acc.statusNote ? (
                            <div className="qov-account-note">{acc.statusNote}</div>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                ) : null}
              </section>
            ) : null}
          </>
        )}
          </>
        )}
      </div>
    </div>,
    document.body,
  );
}

export interface StatusQuotaStripProps {
  hostId?: string | null;
  hosts?: readonly HostQuotaTarget[];
  focusedAgent?: FocusedQuotaAgentContext | null;
}

export const StatusQuotaStrip = memo(function StatusQuotaStrip({
  hostId,
  hosts,
  focusedAgent,
}: StatusQuotaStripProps) {
  const effectiveHostsKey = useMemo(() => {
    if (hosts && hosts.length > 0) {
      const seen = new Map<string, string>();
      for (const h of hosts) {
        if (!h || typeof h.id !== "string") continue;
        const id = h.id.trim();
        if (!id) continue;
        const name = typeof h.name === "string" && h.name.trim() ? h.name.trim() : "";
        if (!seen.has(id) || (!seen.get(id) && name)) {
          seen.set(id, name);
        }
      }
      return [...seen.entries()].map(([id, name]) => `${id}\u0000${name}`).join("\u0001");
    }
    const cleanId = typeof hostId === "string" ? hostId.trim() : "";
    return cleanId ? `${cleanId}\u0000` : "";
  }, [hostId, hosts]);

  const effectiveHosts = useMemo<HostQuotaTarget[]>(() => {
    if (!effectiveHostsKey) return [];
    const list: HostQuotaTarget[] = [];
    for (const part of effectiveHostsKey.split("\u0001")) {
      if (!part) continue;
      const sep = part.indexOf("\u0000");
      const id = sep >= 0 ? part.slice(0, sep) : part;
      const name = sep >= 0 ? part.slice(sep + 1) : "";
      if (id) list.push({ id, name });
    }
    return list;
  }, [effectiveHostsKey]);

  const alertsEnabled = quotaAlertPrefsStore.use((s) => s.alertsEnabled);
  const warnRemainingPct = quotaAlertPrefsStore.use((s) => s.warnRemainingPct);
  const { aggregated, loading, updatedAt } = useMultiHostQuotas(effectiveHosts, {
    warnRemainingPct,
  });
  const shellModalOpen = shellStore.use((s) =>
    Boolean(s.palette || s.settings || s.browserHubOpen || s.recoveryOpen),
  );

  const stripRef = useRef<HTMLDivElement | null>(null);
  const [stripWidth, setStripWidth] = useState(0);
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [popoverTab, setPopoverTab] = useState<"quotas" | "spend">("quotas");
  const [anchorEl, setAnchorEl] = useState<HTMLElement | null>(null);
  const [focusedGroupId, setFocusedGroupId] = useState<string | null>(null);
  const [hoverRect, setHoverRect] = useState<{ left: number; bottom: number } | null>(null);
  const usage24h = useMultiHostUsage(effectiveHosts, "24h");

  const openChipHover = useCallback((el: HTMLElement | null) => {
    if (!el || typeof window === "undefined") return;
    const r = el.getBoundingClientRect();
    const cardWidth = 272;
    const left = Math.max(12, Math.min(Math.round(r.left), Math.max(12, window.innerWidth - cardWidth - 12)));
    const bottom = Math.max(36, Math.round(window.innerHeight - r.top + 8));
    setHoverRect({ left, bottom });
  }, []);

  const closeChipHover = useCallback(() => {
    setHoverRect(null);
  }, []);

  useEffect(() => {
    if (shellModalOpen) {
      setPopoverOpen(false);
    }
  }, [shellModalOpen]);

  useEffect(() => {
    if (!popoverOpen || typeof window === "undefined") return;
    window.dispatchEvent(
      new CustomEvent(QUOTA_OVERLAY_OPEN_EVENT, {
        detail: { source: "status-popover" },
      }),
    );
  }, [popoverOpen]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onOtherQuotaOverlayOpen = (event: Event) => {
      const detail = (event as CustomEvent<{ source?: string }>).detail;
      if (detail?.source !== "status-popover") {
        setPopoverOpen(false);
      }
    };
    window.addEventListener(QUOTA_OVERLAY_OPEN_EVENT, onOtherQuotaOverlayOpen);
    return () => window.removeEventListener(QUOTA_OVERLAY_OPEN_EVENT, onOtherQuotaOverlayOpen);
  }, []);

  useEffect(() => {
    if (effectiveHosts.length === 0) return;
    let cancelled = false;
    let coldRetryTimer: ReturnType<typeof setTimeout> | null = null;

    const pollIfVisible = () => {
      if (cancelled) return;
      if (isWindowEffectivelyHidden()) return;
      void fetchMultiHostQuotas(effectiveHosts);
    };

    pollIfVisible();

    const coldHostsOf = () => effectiveHosts.filter((h) => { const s = getHostQuotasSnapshot(h.id); return s.updatedAt === 0 && s.quotas.length === 0 && s.accounts.length === 0; });
    if (coldHostsOf().length > 0) {
      coldRetryTimer = setTimeout(() => {
        coldRetryTimer = null;
        if (cancelled || isWindowEffectivelyHidden()) return;
        const stillCold = coldHostsOf();
        if (stillCold.length > 0) void fetchMultiHostQuotas(stillCold);
      }, COLD_QUOTA_RETRY_DELAY_MS);
    }

    const interval = setInterval(pollIfVisible, HOST_QUOTAS_POLL_MS);

    const offVisibility = subscribeWindowVisibility((hiddenNow) => {
      if (cancelled || hiddenNow) return;
      const snap = getMultiHostQuotasSnapshot(effectiveHosts);
      if (
        !snap.anyLoaded ||
        snap.aggregated.bars.length === 0 ||
        Date.now() - snap.updatedAt >= HOST_QUOTAS_POLL_MS
      ) {
        void fetchMultiHostQuotas(effectiveHosts);
      }
    });

    return () => {
      cancelled = true;
      clearInterval(interval);
      if (coldRetryTimer !== null) clearTimeout(coldRetryTimer);
      offVisibility();
    };
  }, [effectiveHosts]);

  useIsomorphicLayoutEffect(() => {
    const el = stripRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    // Measure the parent container when `.v3-quota-strip` shrink-wraps beside sibling left telemetry,
    // so an initial compact pill (`额度`, ~54px) never traps `stripWidth` in a collapse feedback loop.
    const hostEl = el.parentElement?.classList.contains("v3-status-left-telemetry") ? el.parentElement : el;
    const measure = () => {
      const nextW = Math.floor(hostEl.clientWidth);
      setStripWidth((prev) => (Math.abs(prev - nextW) >= RESIZE_EPSILON_PX ? nextW : prev));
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
    const ro = new ResizeObserver(scheduleMeasure);
    ro.observe(hostEl);
    return () => {
      if (roRaf !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(roRaf);
      }
      ro.disconnect();
    };
  }, []);

  const groups = aggregated.groups;
  const isMultiHost = effectiveHosts.length > 1;

  const multiHostInputs = useMemo<MultiHostQuotaInput[]>(
    () =>
      effectiveHosts.map((h) => {
        const entry = getHostQuotasSnapshot(h.id);
        return {
          hostId: h.id,
          hostName: h.name || h.id,
          quotas: entry.quotas,
          accounts: entry.accounts,
          updatedAt: entry.updatedAt,
          sources: entry.sources,
        };
      }),
    // Depend on `aggregated` so inputs re-sync whenever any host snapshot changes.
    [effectiveHosts, aggregated],
  );

  const selection = useMemo<ContextualStatusQuotaSelection>(
    () =>
      selectContextualStatusQuota({
        groups: aggregated.groups,
        accounts: aggregated.accounts,
        focusedAgent,
      }),
    [aggregated.accounts, aggregated.groups, focusedAgent],
  );

  const hasPrimary = Boolean(selection.primaryGroup || selection.primaryAccount);
  const collapseToAggregate = hasPrimary && computeVisibleQuotaChipCount(stripWidth, 1) === 0;

  const hiddenAlertSummary = useMemo(() => {
    const alertingHidden = groups.filter(
      (g) => g.alertSeverity !== null && g.id !== selection.primaryGroup?.id,
    );
    if (alertingHidden.length === 0) return "";
    return alertingHidden
      .map((g) => {
        const pct = Math.round(g.minRemainPct);
        return g.alertSeverity === "exhausted" || pct <= 0
          ? `${g.shortLabel} 已耗尽`
          : `${g.shortLabel} 仅剩 ${pct}%`;
      })
      .join("、");
  }, [groups, selection.primaryGroup?.id]);

  const { worstTone, worstAlert } = useMemo(() => {
    if (groups.length > 0) return resolveWorstQuotaStatus(groups);
    return {
      worstTone: resolveWorstAccountsTone(aggregated.accounts),
      worstAlert: null as QuotaAlertSeverity | null,
    };
  }, [aggregated.accounts, groups]);

  const togglePopover = useCallback(
    (trigger: HTMLElement, groupId: string | null, tab: "quotas" | "spend" = "quotas") => {
      if (popoverOpen && focusedGroupId === groupId && popoverTab === tab) {
        setPopoverOpen(false);
        return;
      }
      setAnchorEl(trigger);
      setFocusedGroupId(groupId);
      setPopoverTab(tab);
      setPopoverOpen(true);
    },
    [focusedGroupId, popoverOpen, popoverTab],
  );

  const focusedSessionSpend =
    focusedAgent && !focusedAgent.isShell && typeof focusedAgent.costUsd === "number" && focusedAgent.costUsd > 0
      ? focusedAgent.costUsd
      : 0;
  const focusedHarnessSpend = useMemo(() => {
    if (!focusedAgent || focusedAgent.isShell || !usage24h.available) return 0;
    const h = (focusedAgent.harness ?? "").trim().toLowerCase();
    if (!h) return 0;
    const norm = h === "claude-code" ? "claude" : h === "dsh-tui" || h === "dst" ? "dsh" : h;
    const hit = usage24h.byHarness.find((r) => {
      const k = r.key.trim().toLowerCase();
      return k === h || k === norm;
    });
    return hit && hit.costUsd > 0 ? hit.costUsd : 0;
  }, [focusedAgent, usage24h.available, usage24h.byHarness]);
  const nonOAuthSpendUsd =
    focusedAgent && !focusedAgent.isShell && !selection.matchedWindow
      ? focusedSessionSpend > 0
        ? focusedSessionSpend
        : focusedHarnessSpend
      : !hasPrimary && usage24h.available && usage24h.total.costUsd > 0
        ? usage24h.total.costUsd
        : 0;
  const showNonOAuthSpendChip = nonOAuthSpendUsd > 0;
  const safeFocusedModel = sanitizePlausibleModelId(focusedAgent?.model);
  const spendChipLabel =
    focusedAgent && !focusedAgent.isShell && !selection.matchedWindow
      ? resolveSpendChipLabel(focusedAgent.harness, safeFocusedModel)
      : "24h 估值";

  useEffect(() => {
    if (effectiveHosts.length === 0) return;
    if (focusedAgent && !focusedAgent.isShell && !selection.matchedWindow && focusedSessionSpend === 0) {
      void fetchMultiHostUsage(effectiveHosts, "24h");
    }
  }, [effectiveHosts, focusedAgent, focusedSessionSpend, selection.matchedWindow]);

  const closePopover = useCallback(() => {
    setPopoverOpen(false);
  }, []);

  const primaryGroup = selection.primaryGroup;
  const primaryAccount = selection.primaryAccount;
  const overviewHint = hiddenAlertSummary
    ? `提醒：${hiddenAlertSummary}\n点击展开 OAuth 订阅额度总览`
    : "点击展开 OAuth 订阅额度总览";
  const hiddenAlert = selection.hiddenAlertSeverity ? (
    <span
      className={`v3-quota-overflow-alert-dot ${selection.hiddenAlertSeverity === "warn" ? "is-warn" : "is-bad"}`}
      aria-hidden="true"
    />
  ) : null;

  return (
    <div
      ref={stripRef}
      className={`v3-quota-strip${!hasPrimary ? " is-empty" : ""}`}
      data-testid="status-quota-strip"
      onMouseLeave={closeChipHover}
    >
      {showNonOAuthSpendChip ? (
        <button
          type="button"
          className={`v3-status-btn v3-quota-chip v3-spend-chip mono${popoverOpen && popoverTab === "spend" ? " is-active" : ""}`}
          data-testid="status-spend-chip"
          data-contextual={focusedAgent && !focusedAgent.isShell ? "true" : "false"}
          aria-expanded={popoverOpen && popoverTab === "spend"}
          title={`API 折算估值（含订阅缓存）· ${spendChipLabel} ${formatSpendUsd(nonOAuthSpendUsd)}\n点击查看花费分布与订阅额度`}
          onMouseEnter={(e) => openChipHover(e.currentTarget)}
          onFocus={(e) => openChipHover(e.currentTarget)}
          onBlur={closeChipHover}
          onClick={(e) => {
            closeChipHover();
            togglePopover(e.currentTarget, "__spend__", "spend");
          }}
        >
          {focusedAgent?.harness || safeFocusedModel ? (
            <ModelBrandIcon provider={focusedAgent?.harness} model={safeFocusedModel} label={spendChipLabel} size={13} />
          ) : (
            <Gauge size={12} aria-hidden="true" />
          )}
          <span className="v3-quota-chip-name">{spendChipLabel}</span>
          <span className="v3-spend-chip-val num" data-testid="status-quota-overflow">
            {formatSpendUsd(nonOAuthSpendUsd)}
          </span>
          {hiddenAlert}
        </button>
      ) : !hasPrimary ? (
        <button
          type="button"
          className={`v3-status-btn v3-quota-empty-btn${popoverOpen ? " is-active" : ""}`}
          data-testid="status-quota-empty"
          title="查看 OAuth 订阅额度"
          aria-expanded={popoverOpen}
          onClick={(e) => togglePopover(e.currentTarget, null)}
        >
          <Gauge size={12} aria-hidden="true" />
          <span>额度</span>
        </button>
      ) : collapseToAggregate ? (
        <button
          type="button"
          className={`v3-status-btn v3-quota-overflow-btn v3-quota-aggregate-btn mono tone-${worstTone} is-${worstTone}${worstAlert ? ` alert-${worstAlert}` : ""}${popoverOpen && focusedGroupId === "__overflow__" ? " is-active" : ""}`}
          data-testid="status-quota-overflow"
          title={overviewHint}
          aria-expanded={popoverOpen && focusedGroupId === "__overflow__"}
          onClick={(e) => togglePopover(e.currentTarget, "__overflow__")}
        >
          <Gauge size={12} aria-hidden="true" />
          <span>额度</span>
          {worstAlert ? (
            <AlertTriangle size={11} className="v3-quota-alert-ic" aria-hidden="true" />
          ) : null}
        </button>
      ) : (
        <>
          {primaryGroup ? (() => {
            const g = primaryGroup;
            const allWindows = selectStatusChipWindows(g);
            const compactToTightest =
              stripWidth > 0 && stripWidth < QUOTA_CHIP_DUAL_MIN_WIDTH_PX && allWindows.length > 1;
            const visibleWindows: StatusChipWindowSummary[] = compactToTightest
              ? [
                  allWindows.reduce((tightest, candidate) =>
                    candidate.remainPct < tightest.remainPct ? candidate : tightest,
                  ),
                ]
              : allWindows;
            const hostNames = g.hostNames ?? [];
            const hideHostBadgeForTightWidth =
              stripWidth > 0 && stripWidth < QUOTA_CHIP_HOST_BADGE_MIN_WIDTH_PX && visibleWindows.length > 1;
            const hostBadge = hideHostBadgeForTightWidth
              ? ""
              : isMultiHost && hostNames.length > 1
                ? `${hostNames.length}设备`
                : isMultiHost && hostNames.length === 1
                  ? compactHostTag(hostNames[0]!)
                  : "";
            const hostTooltipNote =
              hostNames.length > 0 ? ` · 设备：${hostNames.join("、")}` : "";
            const staleTooltipNote = g.stale ? " · 上次成功读取（缓存）" : "";
            const contextPrefix = selection.matchedWindow ? "当前窗口 · " : "";
            const tooltipLines = allWindows
              .map((w) => {
                const winPrefix = w.tag ? `${w.tag} ` : "";
                const pctText = w.exhausted ? "已用完" : `剩 ${Math.round(w.remainPct)}%`;
                const reset = w.resetText ? `（${formatResetCountdownText(w.resetText)}）` : "";
                return `${winPrefix}${pctText}${reset}`;
              })
              .join(" · ");
            const distinctVisibleTones = new Set(visibleWindows.map((w) => w.tone));
            const hasMixedWindowTones =
              visibleWindows.length > 1 && distinctVisibleTones.size > 1;
            const chipSurfaceTone: InlineQuotaTone = hasMixedWindowTones
              ? "ok"
              : (visibleWindows[0]?.tone ?? g.tone);
            const chipSurfaceAlertSeverity: QuotaAlertSeverity | null = hasMixedWindowTones
              ? null
              : visibleWindows.reduce<QuotaAlertSeverity | null>((worst, w) => {
                  if (!w.alertSeverity) return worst;
                  if (!worst || ALERT_RANK[w.alertSeverity] > ALERT_RANK[worst]) {
                    return w.alertSeverity;
                  }
                  return worst;
                }, null) ?? (chipSurfaceTone === "ok" ? null : g.alertSeverity);
            return (
              <button
                key={g.id}
                type="button"
                className={`v3-status-btn v3-quota-chip mono tone-${chipSurfaceTone} is-${chipSurfaceTone}${visibleWindows.length > 1 ? " is-multi-window" : ""}${hasMixedWindowTones ? " is-mixed-window-tones" : ""}${g.stale ? " is-stale" : ""}${chipSurfaceAlertSeverity ? ` alert-${chipSurfaceAlertSeverity}` : ""}${popoverOpen && focusedGroupId === g.id ? " is-active" : ""}`}
                data-testid="status-quota-chip"
                data-provider={g.id}
                data-stale={g.stale ? "true" : undefined}
                data-contextual={selection.matchedWindow ? "true" : "false"}
                data-window-count={String(visibleWindows.length)}
                data-chip-tone={chipSurfaceTone}
                data-group-tone={g.tone}
                data-mixed-window-tones={hasMixedWindowTones ? "true" : undefined}
                aria-expanded={popoverOpen && focusedGroupId === g.id}
                title={`${contextPrefix}${g.title} · ${tooltipLines}${staleTooltipNote}${hostTooltipNote}\n${overviewHint}`}
                onMouseEnter={(e) => openChipHover(e.currentTarget)}
                onFocus={(e) => openChipHover(e.currentTarget)}
                onBlur={closeChipHover}
                onClick={(e) => {
                  closeChipHover();
                  togglePopover(e.currentTarget, g.id);
                }}
              >
                <ModelBrandIcon provider={g.brandProvider} label={g.title} size={13} />
                <span className="v3-quota-chip-name">{g.shortLabel}</span>
                <span className="v3-quota-chip-windows" data-testid="status-quota-overflow">
                  {visibleWindows.map((win, idx) => {
                    const remainRounded = Math.round(win.remainPct);
                    const pctLabel = win.exhausted
                      ? "已用完"
                      : visibleWindows.length === 1
                        ? `剩 ${remainRounded}%`
                        : `${remainRounded}%`;
                    return (
                      <Fragment key={`${win.kind}-${idx}`}>
                        {idx > 0 ? (
                          <span
                            className="v3-quota-win-sep"
                            style={hasMixedWindowTones ? { marginRight: 0 } : undefined}
                            aria-hidden="true"
                          />
                        ) : null}
                        <span
                          className={`v3-quota-win-seg tone-${win.tone}`}
                          data-window-kind={win.kind}
                          data-window-tone={win.tone}
                          style={resolveStatusChipWindowSegmentStyle(win.tone, hasMixedWindowTones)}
                        >
                          <QuotaMicroRing
                            remainPct={win.remainPct}
                            tone={win.tone}
                            exhausted={win.exhausted}
                          />
                          {win.tag ? (
                            <span
                              className="v3-quota-win-tag"
                              style={resolveStatusChipWindowTagStyle(win.tone, hasMixedWindowTones)}
                            >
                              {win.tag}
                            </span>
                          ) : null}
                          <span
                            className={`v3-quota-chip-pct num tone-${win.tone}`}
                            style={resolveStatusChipWindowPctStyle(win.tone, hasMixedWindowTones)}
                          >
                            {pctLabel}
                          </span>
                        </span>
                      </Fragment>
                    );
                  })}
                </span>
                {hostBadge ? <span className="v3-quota-host-tag">{hostBadge}</span> : null}
                {g.alertSeverity ? (
                  <AlertTriangle
                    size={11}
                    className="v3-quota-alert-ic"
                    style={resolveAlertIconStyle(g.alertSeverity, hasMixedWindowTones)}
                    aria-hidden="true"
                  />
                ) : null}
                {hiddenAlert}
              </button>
            );
          })() : primaryAccount ? (() => {
            const acc = primaryAccount;
            const shortLabel = resolveAccountChipShortLabel(acc);
            const statusText = resolveAccountChipStatusText(acc);
            const accTone = resolveAccountChipTone(acc);
            const needsAttention = isAttentionAccountStatus(acc.status);
            const hostNames = acc.hostNames ?? [];
            const hostBadge =
              isMultiHost && hostNames.length > 1
                ? `${hostNames.length}设备`
                : isMultiHost && hostNames.length === 1
                  ? compactHostTag(hostNames[0]!)
                  : "";
            const hostTooltipNote =
              hostNames.length > 0 ? ` · 设备：${hostNames.join("、")}` : "";
            const noteSuffix = acc.statusNote ? ` · ${acc.statusNote}` : "";
            const accStale = Boolean((acc as { stale?: boolean }).stale);
            const accStaleNote = accStale ? " · 上次成功读取（缓存）" : "";
            const contextPrefix = selection.matchedWindow ? "当前窗口 · " : "";
            const accountFocusKey = acc.providerKey;
            return (
              <button
                key={`${acc.id}-${acc.source}`}
                type="button"
                className={`v3-status-btn v3-quota-chip is-account-only mono tone-${accTone} is-${accTone}${accStale ? " is-stale" : ""}${popoverOpen && focusedGroupId === accountFocusKey ? " is-active" : ""}`}
                data-testid="status-quota-chip"
                data-provider={acc.providerKey}
                data-account-only="true"
                data-stale={accStale ? "true" : undefined}
                data-contextual={selection.matchedWindow ? "true" : "false"}
                aria-expanded={popoverOpen && focusedGroupId === accountFocusKey}
                title={`${contextPrefix}${acc.providerTitle} · ${statusText}${noteSuffix}${accStaleNote}${hostTooltipNote}\n${overviewHint}`}
                onMouseEnter={(e) => openChipHover(e.currentTarget)}
                onFocus={(e) => openChipHover(e.currentTarget)}
                onBlur={closeChipHover}
                onClick={(e) => {
                  closeChipHover();
                  togglePopover(e.currentTarget, accountFocusKey);
                }}
              >
                <ModelBrandIcon provider={acc.brandProvider} label={acc.providerTitle} size={13} />
                <span className="v3-quota-chip-name">{shortLabel}</span>
                <span className="v3-quota-chip-pct num" data-testid="status-quota-overflow">{statusText}</span>
                {hostBadge ? <span className="v3-quota-host-tag">{hostBadge}</span> : null}
                {needsAttention ? (
                  <AlertTriangle size={11} className="v3-quota-alert-ic" aria-hidden="true" />
                ) : null}
                {hiddenAlert}
              </button>
            );
          })() : null}
        </>
      )}

      {!popoverOpen && hoverRect && (showNonOAuthSpendChip || primaryGroup || primaryAccount) && typeof document !== "undefined"
        ? createPortal(
            <div
              className="v3-rt-hover-card is-portal v3-quota-hover-card"
              role="tooltip"
              data-testid="status-quota-hover-card"
              style={{ left: hoverRect.left, bottom: hoverRect.bottom }}
            >
              {showNonOAuthSpendChip ? (
                <>
                  <div className="v3-rt-card-head">
                    {focusedAgent?.harness || safeFocusedModel ? (
                      <ModelBrandIcon provider={focusedAgent?.harness} model={safeFocusedModel} label={spendChipLabel} size={13} />
                    ) : (
                      <Gauge size={13} />
                    )}
                    <span className="truncate">{spendChipLabel}</span>
                    <span className="v3-qh-tag">API 计费</span>
                  </div>
                  <div className="v3-rt-card-rows mono">
                    <div className="v3-rt-card-row">
                      <span>当前消费</span>
                      <b className="num">{formatSpendUsd(nonOAuthSpendUsd)}</b>
                    </div>
                    {usage24h.available && usage24h.total.costUsd > 0 ? (
                      <div className="v3-rt-card-row">
                        <span>今日全机合计</span>
                        <b className="num">{formatSpendUsd(usage24h.total.costUsd)}</b>
                      </div>
                    ) : null}
                  </div>
                </>
              ) : primaryGroup ? (
                <>
                  <div className="v3-rt-card-head">
                    <ModelBrandIcon provider={primaryGroup.brandProvider} label={primaryGroup.title} size={13} />
                    <span className="truncate">{primaryGroup.title}</span>
                    {selection.matchedWindow ? <span className="v3-qh-tag">当前窗口</span> : null}
                    {primaryGroup.stale ? <span className="v3-qh-tag" data-testid="status-quota-hover-stale">缓存</span> : null}
                    {isMultiHost && (primaryGroup.hostNames?.length ?? 0) > 0 ? (
                      <span className="v3-qh-host mono">{primaryGroup.hostNames!.length}设备</span>
                    ) : null}
                  </div>
                  <div className="v3-rt-card-rows mono">
                    {(primaryGroup.bars.length > 0 ? primaryGroup.bars.slice(0, 4) : []).map((bar, bi) => {
                      const remainRounded = Math.round(bar.remainPct);
                      const barTone =
                        remainRounded <= BAR_TONE_BAD_BELOW_PCT
                          ? "bad"
                          : remainRounded < BAR_TONE_WARN_BELOW_PCT
                            ? "warn"
                            : "ok";
                      return (
                        <div key={`${bar.label}-${bi}`} className="v3-rt-card-row">
                          <span className="v3-rt-row-ic truncate">
                            <QuotaMicroRing remainPct={bar.remainPct} tone={barTone} exhausted={remainRounded <= 0} />
                            <span className="truncate">{normalizeQuotaWindowLabel(bar.label)}</span>
                          </span>
                          <b className={`num v3-qh-pct tone-${barTone}`}>
                            {remainRounded <= 0 ? "已用完" : `剩 ${remainRounded}%`}
                            {bar.resetText ? ` · ${formatResetCountdownText(bar.resetText)}` : ""}
                          </b>
                        </div>
                      );
                    })}
                    {primaryGroup.stale ? (
                      <div className="v3-rt-card-sub">上次成功读取（刷新恢复后自动更新）</div>
                    ) : null}
                    {isMultiHost && (primaryGroup.hostNames?.length ?? 0) > 0 ? (
                      <div className="v3-rt-card-sub truncate">
                        设备：{primaryGroup.hostNames!.join(" · ")}
                      </div>
                    ) : null}
                  </div>
                </>
              ) : primaryAccount ? (
                <>
                  <div className="v3-rt-card-head">
                    <ModelBrandIcon provider={primaryAccount.brandProvider} label={primaryAccount.providerTitle} size={13} />
                    <span className="truncate">{primaryAccount.providerTitle}</span>
                    <span className="v3-qh-tag">{ACCOUNT_STATUS_META[primaryAccount.status]?.label || primaryAccount.status}</span>
                  </div>
                  {primaryAccount.statusNote ? (
                    <div className="v3-rt-card-sub">{primaryAccount.statusNote}</div>
                  ) : null}
                </>
              ) : null}
              {hiddenAlertSummary ? (
                <div className="v3-qh-alert" data-testid="status-quota-hover-alert">
                  <AlertTriangle size={11.5} />
                  <span>{hiddenAlertSummary}</span>
                </div>
              ) : null}
              <div className="v3-qh-foot">点击展开订阅额度与 API 花费总览</div>
            </div>,
            document.body,
          )
        : null}

      {popoverOpen ? (
        <QuotaOverviewPopover
          key={popoverTab}
          hosts={effectiveHosts}
          multiHostInputs={multiHostInputs}
          aggregated={aggregated}
          selection={selection}
          anchorEl={anchorEl}
          stripEl={stripRef.current}
          stripWidth={stripWidth}
          groupCount={groups.length}
          updatedAt={updatedAt}
          loading={loading}
          alertsEnabled={alertsEnabled}
          warnRemainingPct={warnRemainingPct}
          focusedGroupId={focusedGroupId}
          initialTab={popoverTab}
          fallbackSpendUsd={nonOAuthSpendUsd}
          onClose={closePopover}
        />
      ) : null}
    </div>
  );
});
