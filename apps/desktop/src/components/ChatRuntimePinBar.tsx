import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import {
  CheckCircle2,
  ChevronDown,
  Circle,
  ExternalLink,
  Loader2,
  XCircle,
} from "lucide-react";
import {
  extractTodoListFromEvents,
  normalizeTodoStatus,
  summarizeTodoItems,
  type Agent,
  type ConvEvent,
} from "@herdr-pocket/protocol";
import { rpcCall } from "../lib/relay";
import { liveStore } from "../lib/store";
import {
  clientFallbackTodoStore,
  reconcileAgentTodoList,
  selectClientFallbackTodoForAgent,
  type AgentProcessInfo,
  type AgentRuntimeInfo,
  type AgentTodoItem,
  type AgentTodoList,
  type AgentTodoStatus,
  type AgentTodoSummary,
  type AgentWithRuntime,
} from "../lib/floatingDock";
import "../styles/runtime-dock.css";

export { normalizeTodoStatus, summarizeTodoItems };
export type {
  AgentProcessInfo,
  AgentRuntimeInfo,
  AgentTodoItem,
  AgentTodoList,
  AgentTodoStatus,
  AgentTodoSummary,
};

export const CHAT_RUNTIME_PIN_STORAGE_KEY = "herdr-pocket-chat-runtime-pin-v1";
const SECONDS_PER_MINUTE = 60;
const SECONDS_PER_HOUR = 3_600;
const KB_PER_MB = 1_024;
const KB_PER_GB = 1_024 * 1_024;
const DECIMAL_ROUND_FACTOR = 10;

/**
 * Extracts a normalized `AgentTodoList` from ChatUI `ConvEvent[]` across all major harnesses,
 * delegating directly to the shared `@herdr-pocket/protocol` `extractTodoListFromEvents` engine
 * so hostd `TodoProjection` and desktop/client fallback remain in 100% parity.
 */
export function extractClientFallbackTodoList(
  events: readonly ConvEvent[],
  harness: string,
  opts?: { preserveEmptyClear?: boolean },
): AgentTodoList | null {
  return extractTodoListFromEvents(events, harness, opts);
}

// ---------------------------------------------------------------------------
// Shared Display Formatting Helpers
// ---------------------------------------------------------------------------

export function formatProcessElapsed(elapsedSec?: number): string | null {
  if (typeof elapsedSec !== "number" || !Number.isFinite(elapsedSec) || elapsedSec < 0) return null;
  const total = Math.floor(elapsedSec);
  if (total < SECONDS_PER_MINUTE) return `${total}s`;
  if (total < SECONDS_PER_HOUR) {
    const mins = Math.floor(total / SECONDS_PER_MINUTE);
    const secs = total % SECONDS_PER_MINUTE;
    return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
  }
  const hrs = Math.floor(total / SECONDS_PER_HOUR);
  const mins = Math.floor((total % SECONDS_PER_HOUR) / SECONDS_PER_MINUTE);
  return mins > 0 ? `${hrs}h ${mins}m` : `${hrs}h`;
}

export function formatProcessRss(rssKb?: number): string | null {
  if (typeof rssKb !== "number" || !Number.isFinite(rssKb) || rssKb <= 0) return null;
  if (rssKb >= KB_PER_GB) {
    const gb = Math.round((rssKb / KB_PER_GB) * DECIMAL_ROUND_FACTOR) / DECIMAL_ROUND_FACTOR;
    return `${gb} GB`;
  }
  if (rssKb >= KB_PER_MB) {
    return `${Math.round(rssKb / KB_PER_MB)} MB`;
  }
  return `${Math.round(rssKb)} KB`;
}

export function formatProcessCpu(cpuPct?: number): string | null {
  if (typeof cpuPct !== "number" || !Number.isFinite(cpuPct) || cpuPct < 0) return null;
  const rounded = Math.round(cpuPct * DECIMAL_ROUND_FACTOR) / DECIMAL_ROUND_FACTOR;
  return `${rounded}%`;
}

export const RADIAL_RING_RADIUS = 5.6;
export const RADIAL_RING_CIRCUMFERENCE = Number((2 * Math.PI * RADIAL_RING_RADIUS).toFixed(2));
const RADIAL_RING_INDETERMINATE_DASH = "10.5 25";
const RADIAL_RING_MIN_VISIBLE_PCT = 6;
const RADIAL_RING_LIVE_MIN_VISIBLE_PCT = 10;
const RADIAL_RING_LIVE_MAX_PCT = 85;

/**
 * Compact SVG radial progress ring rendered directly to the LEFT of `N/M` task counters.
 * Uses a SINGLE cohesive arc per state (never a fixed arc colliding with a separate moving piece):
 * - Live (`0/N` indeterminate): one clean ~30% orbital spinner arc rotating smoothly around `(50%, 50%)`.
 * - Live partial (`k/N`, e.g. `1/6` = 17%, `2/5` = 40%): one unified proportional blue sweep arc
 *   (honest completion ratio, floored only at 10% for tiny fractions like 1/20) rotating smoothly
 *   around the exact `(50%, 50%)` square SVG center via `rt-radial-spin-layer rt-radial-orbit rt-pin-spin`.
 * - All done (`N/N`): calm static mint ring + checkmark (zero motion).
 * - Paused/pending (`!live && !done`): calm static determinate arc from 12 o'clock clockwise.
 */
export function RadialTodoRing({
  size = 14,
  pct,
  live,
  done,
  indeterminate,
  arcClassName,
  className,
}: {
  size?: number;
  pct: number;
  live: boolean;
  done: boolean;
  indeterminate?: boolean;
  arcClassName?: string;
  className?: string;
}) {
  const clampedPct = Math.max(0, Math.min(100, pct));
  const visiblePct = done ? 100 : clampedPct > 0 ? Math.max(RADIAL_RING_MIN_VISIBLE_PCT, clampedPct) : 0;
  const dashOffset = Number((RADIAL_RING_CIRCUMFERENCE * (1 - visiblePct / 100)).toFixed(2));
  const toneCls = done ? " is-done" : live ? " is-live" : "";
  const indetCls = indeterminate ? " is-indeterminate" : "";
  const arcExtra = arcClassName ? ` ${arcClassName}` : "";
  const isOrbiting = live && !done;
  const liveSweepPct = Math.max(RADIAL_RING_LIVE_MIN_VISIBLE_PCT, Math.min(RADIAL_RING_LIVE_MAX_PCT, clampedPct));
  const liveArcLen = Number(((RADIAL_RING_CIRCUMFERENCE * liveSweepPct) / 100).toFixed(2));
  const liveGapLen = Number((RADIAL_RING_CIRCUMFERENCE - liveArcLen + 1).toFixed(2));
  const liveDashArray = indeterminate ? RADIAL_RING_INDETERMINATE_DASH : `${liveArcLen} ${liveGapLen}`;

  return (
    <span
      className={`rt-radial-ring${toneCls}${indetCls}${className ? ` ${className}` : ""}`}
      style={{ width: size, height: size }}
      aria-hidden
    >
      <svg className="rt-radial-svg" viewBox="0 0 16 16" width={size} height={size}>
        <circle className="rt-radial-track" cx="8" cy="8" r={RADIAL_RING_RADIUS} />
        {!isOrbiting ? (
          <circle
            className={`rt-radial-arc${toneCls}${arcExtra}`}
            cx="8"
            cy="8"
            r={RADIAL_RING_RADIUS}
            transform="rotate(-90 8 8)"
            strokeDasharray={RADIAL_RING_CIRCUMFERENCE}
            strokeDashoffset={dashOffset}
          />
        ) : null}
        {done ? (
          <path
            className="rt-radial-check"
            d="M5.4 8.2L7.25 10.05L10.7 6.3"
            fill="none"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        ) : null}
      </svg>
      {isOrbiting ? (
        <svg
          className={`rt-radial-spin-layer rt-radial-orbit rt-pin-spin${toneCls}${indetCls}`}
          viewBox="0 0 16 16"
          width={size}
          height={size}
        >
          <circle
            className={`rt-radial-arc${toneCls}${indetCls}${arcExtra}`}
            cx="8"
            cy="8"
            r={RADIAL_RING_RADIUS}
            strokeDasharray={liveDashArray}
            strokeDashoffset={0}
          />
        </svg>
      ) : null}
    </span>
  );
}

export function renderTodoStatusIcon(status: AgentTodoStatus) {
  switch (status) {
    case "completed":
      return <CheckCircle2 size={14} className="rt-todo-ic is-done" aria-hidden />;
    case "in_progress":
      return <Loader2 size={14} className="rt-todo-ic is-active rt-pin-spin spin" aria-hidden />;
    case "cancelled":
      return <XCircle size={14} className="rt-todo-ic is-cancelled" aria-hidden />;
    default:
      return <Circle size={14} className="rt-todo-ic is-pending" aria-hidden />;
  }
}

// ---------------------------------------------------------------------------
// Per-Agent Pin Bar Expand Persistence
// ---------------------------------------------------------------------------

function readPinExpandedMap(): Record<string, boolean> {
  if (typeof sessionStorage === "undefined") return {};
  try {
    const raw = sessionStorage.getItem(CHAT_RUNTIME_PIN_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, boolean> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "boolean") out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

export function readPinBarExpanded(agentKey: string): boolean {
  return Boolean(readPinExpandedMap()[agentKey]);
}

export function writePinBarExpanded(agentKey: string, expanded: boolean): void {
  if (typeof sessionStorage === "undefined") return;
  try {
    const next = readPinExpandedMap();
    next[agentKey] = expanded;
    sessionStorage.setItem(CHAT_RUNTIME_PIN_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // ignore storage errors
  }
}

// ---------------------------------------------------------------------------
// ChatRuntimePinBar Component
// ---------------------------------------------------------------------------

export type ChatRuntimePinTab = "todos" | "processes";

/**
 * Ready-to-mount 1-line (`28px`) collapsible runtime bar for ChatUI showing live
 * Agent Todo progress and active running child processes with zero emoji and full
 * Light/Dark design-token compliance.
 */
const RUNTIME_PIN_FETCH_TIMEOUT_MS = 8_000;
const DRAWER_OPEN_SETTLE_MS = 260;
const DRAWER_CLOSE_SETTLE_MS = 200;
const PIN_DRAWER_DEFAULT_MAX_HEIGHT_PX = 480;
const PIN_DRAWER_MIN_HEIGHT_PX = 120;
const PIN_DRAWER_HARD_FLOOR_PX = 80;
const PIN_DRAWER_VIEWPORT_CLEARANCE_PX = 18;
const PIN_DRAWER_PANE_CLEARANCE_PX = 14;
const PIN_DRAWER_PORTAL_THRESHOLD_PX = 260;
const PIN_DRAWER_GAP_ABOVE_BAR_PX = 6;
const PIN_DRAWER_VIEWPORT_EDGE_PX = 12;
const PIN_DRAWER_PORTAL_Z_INDEX = 35;

const useIsomorphicLayoutEffect = typeof document !== "undefined" ? useLayoutEffect : useEffect;

export interface PinDrawerPortalPlacement {
  left: number;
  width: number;
  bottom: number;
  maxHeight: number;
}

export function computePinDrawerMaxHeightPx(wrapEl: HTMLElement | null): number | null {
  if (!wrapEl || typeof window === "undefined") return null;
  const wrapRect = wrapEl.getBoundingClientRect();
  if (wrapRect.height <= 0 || wrapRect.top <= 0) return null;
  const availViewport = Math.floor(wrapRect.top - PIN_DRAWER_VIEWPORT_CLEARANCE_PX);
  const paneBody = wrapEl.closest<HTMLElement>(".v3-pane-body");
  let avail = availViewport;
  if (paneBody) {
    const paneRect = paneBody.getBoundingClientRect();
    if (paneRect.height > 0) {
      const availPane = Math.floor(wrapRect.top - paneRect.top - PIN_DRAWER_PANE_CLEARANCE_PX);
      avail = Math.min(avail, availPane);
    }
  }
  const hardViewportCap = Math.max(PIN_DRAWER_HARD_FLOOR_PX, availViewport);
  const clamped = Math.min(PIN_DRAWER_DEFAULT_MAX_HEIGHT_PX, Math.max(PIN_DRAWER_MIN_HEIGHT_PX, avail));
  return Math.min(clamped, hardViewportCap);
}

/**
 * Computes a viewport-clamped fixed portal placement for `.rt-pin-drawer` when hosted inside
 * a short `.v3-pane-body` whose top `overflow: hidden` would clip the expanded task drawer
 * (e.g. 2-row / 4-pane splits). Returns `null` for tall panes or standalone non-pane stages
 * so in-place CSS positioning remains unchanged there.
 */
export function computePinDrawerPortalPlacement(wrapEl: HTMLElement | null): PinDrawerPortalPlacement | null {
  if (!wrapEl || typeof window === "undefined" || typeof document === "undefined") return null;
  const paneBody = wrapEl.closest<HTMLElement>(".v3-pane-body");
  if (!paneBody) return null;
  const wrapRect = wrapEl.getBoundingClientRect();
  const paneRect = paneBody.getBoundingClientRect();
  if (wrapRect.width <= 0 || wrapRect.height <= 0 || paneRect.height <= 0) return null;
  const availPane = Math.floor(wrapRect.top - paneRect.top - PIN_DRAWER_PANE_CLEARANCE_PX);
  if (availPane >= PIN_DRAWER_PORTAL_THRESHOLD_PX) return null;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const width = Math.max(180, Math.min(Math.round(wrapRect.width), vw - PIN_DRAWER_VIEWPORT_EDGE_PX * 2));
  const left = Math.max(
    PIN_DRAWER_VIEWPORT_EDGE_PX,
    Math.min(Math.round(wrapRect.left), vw - width - PIN_DRAWER_VIEWPORT_EDGE_PX),
  );
  const bottom = Math.max(PIN_DRAWER_VIEWPORT_EDGE_PX, Math.round(vh - wrapRect.top + PIN_DRAWER_GAP_ABOVE_BAR_PX));
  const availViewport = Math.floor(wrapRect.top - PIN_DRAWER_GAP_ABOVE_BAR_PX - PIN_DRAWER_VIEWPORT_EDGE_PX);
  const maxHeight = Math.min(PIN_DRAWER_DEFAULT_MAX_HEIGHT_PX, Math.max(PIN_DRAWER_HARD_FLOOR_PX, availViewport));
  return { left, width, bottom, maxHeight };
}

export type PinBarRuntimeFetchReason = "revision" | "bootstrap_todo" | null;

/**
 * Decides whether `ChatRuntimePinBar` should issue an `agent.runtime` RPC:
 * - Never fetches while the hosting tab is hidden (`visible === false`) or the host is offline.
 * - Re-fetches on `runtimeRevision` bumps only when hostd omitted inline `agent.runtime` (large-fleet budget).
 * - Otherwise runs at most ONE todo-history bootstrap fetch per `(agentKey, sessionKey)` when `todoList` is
 *   still absent, preventing hidden-tab and per-tick `agent.runtime` RPC storms.
 */
export function shouldFetchPinBarRuntime(input: {
  visible: boolean;
  hostOnline: boolean;
  hasSnapshotRuntime: boolean;
  hasSnapshotTodoList: boolean;
  runtimeRevision: number | undefined;
  sessionKey: string | undefined;
  isShell: boolean;
  bootstrappedTodoScope: string | null;
  currentScope: string;
}): PinBarRuntimeFetchReason {
  if (!input.visible || !input.hostOnline) return null;
  if (!input.hasSnapshotRuntime && input.runtimeRevision !== undefined) {
    return "revision";
  }
  if (
    !input.hasSnapshotTodoList &&
    Boolean(input.sessionKey) &&
    !input.isShell &&
    input.bootstrappedTodoScope !== input.currentScope
  ) {
    return "bootstrap_todo";
  }
  return null;
}

export interface ChatRuntimePinBarState {
  visible: boolean;
  expanded: boolean;
}

export function ChatRuntimePinBar({
  agent,
  fallbackTodoList,
  onOpenInspector,
  onStateChange,
  defaultExpanded,
  visible = true,
}: {
  agent: Agent;
  fallbackTodoList?: AgentTodoList | null;
  onOpenInspector?: (tab: ChatRuntimePinTab) => void;
  onStateChange?: (state: ChatRuntimePinBarState) => void;
  defaultExpanded?: boolean;
  visible?: boolean;
}) {
  const snapshotRuntime = (agent as AgentWithRuntime).runtime;
  const runtimeRevision = (agent as Agent & { runtimeRevision?: number }).runtimeRevision;
  const [fetchedRuntime, setFetchedRuntime] = useState<AgentRuntimeInfo | null>(null);
  const hostOnline = liveStore.use((s) => Boolean(s.devices[agent.deviceId]?.online));
  const exitedToShell = Boolean((agent as Agent & { exitedToShell?: boolean }).exitedToShell);
  const storeFallbackTodo = clientFallbackTodoStore.use((s) =>
    selectClientFallbackTodoForAgent(s, agent.key, agent.sessionKey, {
      harness: agent.harness,
      isShell: Boolean(agent.isShell),
      exitedToShell,
    }),
  );
  const runtimeScope = `${agent.key}\u0000${agent.sessionKey ?? ""}`;
  const bootstrappedTodoScopeRef = useRef<string | null>(null);
  const lastFetchedRevisionRef = useRef<string | null>(null);

  useEffect(() => {
    setFetchedRuntime(null);
    bootstrappedTodoScopeRef.current = null;
    lastFetchedRevisionRef.current = null;
  }, [agent.key, agent.sessionKey]);

  const fetchReason = shouldFetchPinBarRuntime({
    visible,
    hostOnline,
    hasSnapshotRuntime: Boolean(snapshotRuntime),
    hasSnapshotTodoList: Boolean(snapshotRuntime?.todoList),
    runtimeRevision,
    sessionKey: agent.sessionKey,
    isShell: Boolean(agent.isShell),
    bootstrappedTodoScope: bootstrappedTodoScopeRef.current,
    currentScope: runtimeScope,
  });

  useEffect(() => {
    // Under large-fleet snapshot pressure, hostd omits inline `agent.runtime` and bumps `runtimeRevision`;
    // also fetch at most once per visible session when inline `todoList` is still absent so hostd registers
    // `runtimeDemand` and seeds historical todos without flooding background tabs or re-firing on process ticks.
    if (!fetchReason) return;
    const revKey = `${runtimeScope}\u0000${runtimeRevision ?? ""}`;
    if (fetchReason === "revision" && lastFetchedRevisionRef.current === revKey) return;
    if (fetchReason === "bootstrap_todo") {
      bootstrappedTodoScopeRef.current = runtimeScope;
    } else {
      lastFetchedRevisionRef.current = revKey;
    }
    let alive = true;
    void rpcCall(agent.deviceId, "agent.runtime", { agent: agent.key }, RUNTIME_PIN_FETCH_TIMEOUT_MS)
      .then((res) => {
        if (alive && res) setFetchedRuntime(res);
      })
      .catch(() => {
        if (alive && fetchReason === "bootstrap_todo" && bootstrappedTodoScopeRef.current === runtimeScope) {
          bootstrappedTodoScopeRef.current = null;
        }
      });
    return () => {
      alive = false;
    };
  }, [agent.deviceId, agent.key, fetchReason, runtimeRevision, runtimeScope]);

  const todoList = useMemo(
    () =>
      reconcileAgentTodoList(
        snapshotRuntime?.todoList,
        fetchedRuntime?.todoList,
        fallbackTodoList,
        storeFallbackTodo,
      ),
    [fallbackTodoList, fetchedRuntime?.todoList, snapshotRuntime?.todoList, storeFallbackTodo],
  );

  const hasTodos = Boolean(todoList && todoList.items.length > 0);

  const [expanded, setExpanded] = useState<boolean>(() =>
    defaultExpanded !== undefined ? defaultExpanded : readPinBarExpanded(agent.key),
  );
  type DrawerPhase = "closed" | "opening" | "open" | "closing";
  const [drawerPhase, setDrawerPhase] = useState<DrawerPhase>(() =>
    (defaultExpanded !== undefined ? defaultExpanded : readPinBarExpanded(agent.key)) ? "open" : "closed",
  );
  const wrapRef = useRef<HTMLElement | null>(null);
  const drawerRef = useRef<HTMLDivElement | null>(null);
  const drawerSettleTimerRef = useRef<number | null>(null);
  const [drawerMaxHeightPx, setDrawerMaxHeightPx] = useState<number | null>(null);
  const [drawerPortal, setDrawerPortal] = useState<PinDrawerPortalPlacement | null>(null);

  const clearDrawerSettleTimer = () => {
    if (drawerSettleTimerRef.current !== null) {
      window.clearTimeout(drawerSettleTimerRef.current);
      drawerSettleTimerRef.current = null;
    }
  };

  useEffect(() => {
    clearDrawerSettleTimer();
    const nextExpanded = defaultExpanded !== undefined ? defaultExpanded : readPinBarExpanded(agent.key);
    setExpanded(nextExpanded);
    setDrawerPhase(nextExpanded ? "open" : "closed");
  }, [agent.key, defaultExpanded]);

  useEffect(() => () => clearDrawerSettleTimer(), []);

  useIsomorphicLayoutEffect(() => {
    if (drawerPhase === "closed" || !visible || typeof window === "undefined") {
      setDrawerMaxHeightPx(null);
      setDrawerPortal(null);
      return;
    }
    const update = () => {
      const portal = computePinDrawerPortalPlacement(wrapRef.current);
      setDrawerPortal((prev) =>
        prev &&
        portal &&
        prev.left === portal.left &&
        prev.width === portal.width &&
        prev.bottom === portal.bottom &&
        prev.maxHeight === portal.maxHeight
          ? prev
          : portal,
      );
      if (portal) {
        setDrawerMaxHeightPx(null);
      } else {
        const next = computePinDrawerMaxHeightPx(wrapRef.current);
        setDrawerMaxHeightPx((prev) => (prev === next ? prev : next));
      }
    };
    update();
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    let ro: ResizeObserver | null = null;
    const wrapEl = wrapRef.current;
    if (typeof ResizeObserver !== "undefined" && wrapEl) {
      ro = new ResizeObserver(update);
      ro.observe(wrapEl);
      const paneBody = wrapEl.closest<HTMLElement>(".v3-pane-body");
      if (paneBody) ro.observe(paneBody);
    }
    return () => {
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
      ro?.disconnect();
    };
  }, [drawerPhase, visible]);

  useEffect(() => {
    if (!visible || (drawerPhase !== "opening" && drawerPhase !== "open")) return;
    const drawer = drawerRef.current;
    if (!drawer || drawer.scrollHeight <= drawer.clientHeight + 2) return;
    const activeRow = drawer.querySelector<HTMLElement>(".rt-pin-todo-row.is-active");
    if (activeRow) {
      const drawerRect = drawer.getBoundingClientRect();
      const rowRect = activeRow.getBoundingClientRect();
      if (rowRect.top < drawerRect.top) {
        drawer.scrollTop = Math.max(0, drawer.scrollTop - (drawerRect.top - rowRect.top));
      } else if (rowRect.bottom > drawerRect.bottom) {
        drawer.scrollTop += rowRect.bottom - drawerRect.bottom;
      }
    }
  }, [drawerPhase, todoList, visible]);

  const onStateChangeRef = useRef(onStateChange);
  onStateChangeRef.current = onStateChange;
  const pinBarRendered = Boolean(hasTodos && todoList);
  const pinBarExpanded = pinBarRendered && expanded;

  useIsomorphicLayoutEffect(() => {
    onStateChangeRef.current?.({ visible: pinBarRendered, expanded: pinBarExpanded });
  }, [pinBarExpanded, pinBarRendered]);

  useEffect(() => {
    return () => {
      onStateChangeRef.current?.({ visible: false, expanded: false });
    };
  }, []);

  const activeTodoHeadline = useMemo(() => {
    if (!todoList || todoList.items.length === 0) return "";
    const inProgress = todoList.items.find((it) => it.status === "in_progress");
    if (inProgress) return inProgress.activeForm || inProgress.content;
    const pending = todoList.items.find((it) => it.status === "pending");
    if (pending) return pending.content;
    return "全部完成";
  }, [todoList]);

  const completed = todoList?.summary.completed ?? 0;
  const total = todoList?.summary.total ?? 0;
  const inProgressCount = todoList?.summary.inProgress ?? 0;
  const pendingCount = todoList?.summary.pending ?? 0;
  const activeTotal = completed + inProgressCount + pendingCount;
  const allTodosDone = hasTodos && pendingCount === 0 && inProgressCount === 0;
  const isLiveRunning = inProgressCount > 0;
  const isIndeterminateProgress = hasTodos && completed === 0 && isLiveRunning;
  const pct = allTodosDone
    ? 100
    : activeTotal > 0
      ? Math.min(100, Math.round((completed / activeTotal) * 100))
      : 0;
  const countSignature = `${completed}/${total}`;
  const headlineSignature = `${countSignature}:${activeTodoHeadline}`;

  // Animate roll transitions only on genuine live updates after initial mount (never flash on cold tab mount).
  const rollBaselineRef = useRef<{
    agentKey: string;
    count: string;
    headline: string;
    countChanged: boolean;
    headlineChanged: boolean;
  }>({
    agentKey: agent.key,
    count: countSignature,
    headline: headlineSignature,
    countChanged: false,
    headlineChanged: false,
  });
  if (rollBaselineRef.current.agentKey !== agent.key) {
    rollBaselineRef.current = {
      agentKey: agent.key,
      count: countSignature,
      headline: headlineSignature,
      countChanged: false,
      headlineChanged: false,
    };
  } else {
    if (rollBaselineRef.current.count !== countSignature) {
      rollBaselineRef.current.count = countSignature;
      rollBaselineRef.current.countChanged = true;
    }
    if (rollBaselineRef.current.headline !== headlineSignature) {
      rollBaselineRef.current.headline = headlineSignature;
      rollBaselineRef.current.headlineChanged = true;
    }
  }
  const shouldRollCount = rollBaselineRef.current.countChanged;
  const shouldRollHeadline = rollBaselineRef.current.headlineChanged;

  // Bottom tray is strictly dedicated to the live task checklist; running processes live in the top rail.
  if (!hasTodos || !todoList) return null;

  const toggleExpanded = () => {
    clearDrawerSettleTimer();
    const next = !expanded;
    setExpanded(next);
    writePinBarExpanded(agent.key, next);
    const reducedMotion =
      typeof window !== "undefined" &&
      Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches);
    if (next) {
      if (reducedMotion) {
        setDrawerPhase("open");
      } else {
        setDrawerPhase("opening");
        drawerSettleTimerRef.current = window.setTimeout(() => {
          drawerSettleTimerRef.current = null;
          setDrawerPhase((cur) => (cur === "opening" ? "open" : cur));
        }, DRAWER_OPEN_SETTLE_MS);
      }
    } else if (reducedMotion) {
      setDrawerPhase("closed");
    } else {
      setDrawerPhase("closing");
      drawerSettleTimerRef.current = window.setTimeout(() => {
        drawerSettleTimerRef.current = null;
        setDrawerPhase((cur) => (cur === "closing" ? "closed" : cur));
      }, DRAWER_CLOSE_SETTLE_MS);
    }
  };

  const showDrawer = visible && drawerPhase !== "closed";
  const progressToneClass = allTodosDone ? " is-done" : isLiveRunning ? " is-live" : "";
  const progressIndeterminateClass = isIndeterminateProgress ? " is-indeterminate" : "";
  const drawerStyle: CSSProperties | undefined = drawerPortal
    ? {
        position: "fixed",
        left: `${drawerPortal.left}px`,
        right: "auto",
        width: `${drawerPortal.width}px`,
        bottom: `${drawerPortal.bottom}px`,
        maxHeight: `${drawerPortal.maxHeight}px`,
        zIndex: PIN_DRAWER_PORTAL_Z_INDEX,
      }
    : drawerMaxHeightPx !== null
      ? { maxHeight: `${drawerMaxHeightPx}px` }
      : undefined;

  const drawerNode = showDrawer ? (
    <div
      ref={drawerRef}
      className={`rt-pin-drawer${drawerPhase === "opening" ? " is-opening" : drawerPhase === "closing" ? " is-closing" : ""}`}
      style={drawerStyle}
      data-testid="chat-runtime-pin-drawer"
      onAnimationEnd={(e) => {
        if (e.target !== e.currentTarget) return;
        clearDrawerSettleTimer();
        if (drawerPhase === "opening") setDrawerPhase("open");
        else if (drawerPhase === "closing") setDrawerPhase("closed");
      }}
    >
      <div className="rt-pin-drawer-head">
        <div className="rt-pin-tabs">
          <div
            className={`rt-pin-tab is-todo is-active${isLiveRunning ? " is-live" : allTodosDone ? " is-done" : ""}`}
            title={todoList.source ? `任务清单（来源 ${todoList.source}）` : "任务清单"}
          >
            <span className={`rt-pin-progress-rail${progressToneClass}${progressIndeterminateClass}`} aria-hidden>
              <RadialTodoRing
                size={13}
                pct={pct}
                live={isLiveRunning}
                done={allTodosDone}
                indeterminate={isIndeterminateProgress}
              />
              <span className="rt-pin-sr-meter">
                <span
                  className={`rt-pin-progress-fill${progressToneClass}${progressIndeterminateClass}`}
                  style={isIndeterminateProgress ? undefined : { width: `${pct}%` }}
                />
              </span>
            </span>
            <span>任务清单</span>
            <span className="rt-pin-tab-count mono num">
              {completed}/{total}
            </span>
          </div>
        </div>
        <div className="rt-pin-drawer-meta">
          {onOpenInspector ? (
            <button
              type="button"
              className="rt-pin-inspect-link"
              title="在实例检查器中打开详细视图"
              onClick={() => onOpenInspector("todos")}
            >
              <ExternalLink size={11} aria-hidden />
              <span>详细</span>
            </button>
          ) : null}
        </div>
      </div>

      <div className="rt-pin-list" role="list" aria-label="任务清单">
        {todoList.items.map((item) => (
          <div
            key={item.id}
            role="listitem"
            className={`rt-pin-todo-row${
              item.status === "completed"
                ? " is-done"
                : item.status === "in_progress"
                  ? " is-active"
                  : item.status === "cancelled"
                    ? " is-cancelled"
                    : ""
            }`}
          >
            {renderTodoStatusIcon(item.status)}
            <div className="rt-todo-copy">
              <span className="rt-todo-text">{item.content}</span>
              {item.status === "in_progress" && item.activeForm && item.activeForm !== item.content ? (
                <span className="rt-todo-active-form truncate" title={item.activeForm}>
                  {item.activeForm}
                </span>
              ) : null}
            </div>
            {item.priority ? (
              <span
                className={`rt-todo-priority mono${
                  /^high|p0|p1|urgent$/i.test(item.priority) ? " is-high" : ""
                }`}
              >
                {item.priority}
              </span>
            ) : null}
          </div>
        ))}
      </div>
    </div>
  ) : null;

  return (
    <section
      ref={wrapRef}
      className={`rt-pin-wrap${expanded ? " is-expanded" : ""}${allTodosDone ? " is-all-done" : ""}${isLiveRunning ? " is-live" : ""}`}
      aria-label="实例任务清单状态条"
      data-testid="chat-runtime-pin-bar"
    >
      <div className="rt-pin-bar">
        <button
          type="button"
          className="rt-pin-trigger"
          aria-expanded={expanded}
          onClick={toggleExpanded}
          title={expanded ? "收起任务清单" : "展开查看完整任务清单"}
        >
          <span className={`rt-pin-pill is-todo${isLiveRunning ? " is-live" : allTodosDone ? " is-done" : ""}`}>
            <RadialTodoRing
              size={14}
              pct={pct}
              live={isLiveRunning}
              done={allTodosDone}
              indeterminate={isIndeterminateProgress}
            />
            <span className="rt-pin-label">任务</span>
            <span className="rt-pin-roll-viewport mono num">
              <span key={countSignature} className={`rt-pin-roll-item${shouldRollCount ? " is-rolling" : ""}`}>
                {countSignature}
              </span>
            </span>
          </span>
          {activeTodoHeadline ? (
            <>
              <span className="rt-pin-sep" aria-hidden>
                ·
              </span>
              <span className="rt-pin-active rt-pin-roll-viewport" title={activeTodoHeadline}>
                <span key={headlineSignature} className={`rt-pin-roll-item${shouldRollHeadline ? " is-rolling" : ""} truncate`}>
                  {activeTodoHeadline}
                </span>
              </span>
            </>
          ) : null}

          <ChevronDown size={13} className={`rt-pin-chev${expanded ? " is-expanded" : ""}`} aria-hidden />
        </button>

        {onOpenInspector ? (
          <div className="rt-pin-actions">
            <button
              type="button"
              className="rt-pin-open-btn"
              title="在实例检查器中打开任务清单"
              aria-label="在实例检查器中打开任务清单"
              onClick={() => onOpenInspector("todos")}
            >
              <ExternalLink size={11} aria-hidden />
            </button>
          </div>
        ) : null}

        {!expanded ? (
          <span className="rt-pin-sr-meter" aria-hidden>
            <span
              className={`rt-pin-bar-progress-fill${progressToneClass}${progressIndeterminateClass}`}
              style={isIndeterminateProgress ? undefined : { width: `${pct}%` }}
            />
          </span>
        ) : null}
      </div>

      {drawerNode && drawerPortal && visible && typeof document !== "undefined"
        ? createPortal(drawerNode, document.body)
        : drawerNode}
    </section>
  );
}
