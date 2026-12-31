import { memo, useEffect, useId, useMemo, useState, type CSSProperties } from "react";
import { AtSign, Columns2, GitBranch } from "lucide-react";
import type { SubSession, SwarmHiveOverview, SwarmHiveWorkerSummary } from "@herdr-pocket/protocol";
import { assetUrl } from "../../lib/bridge";
import {
  buildSwarmMeshTopology,
  shouldAnimateSwarmMesh,
  type SwarmPeerSignal,
} from "../../lib/swarmMeshTopology";
import {
  SWARM_QUEEN_KEY,
  useSwarmMessageSignals,
  type SwarmMessageSignal,
} from "../../lib/swarmMessageSignals";

if (typeof document !== "undefined") {
  void import("../../styles/swarm-hive-mesh.css");
}

/**
 * Crisp geometric SVG honeycomb/hexagon cluster glyph for Antigravity `/swarm` Hive UI.
 * Strictly zero-Emoji, scalable vector stroke using `currentColor`.
 */
export const SwarmHexIcon = memo(function SwarmHexIcon({
  size = 13,
  className,
}: {
  size?: number;
  className?: string;
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <polygon points="12 2.5 19.5 6.8 19.5 15.4 12 19.7 4.5 15.4 4.5 6.8" />
      <circle cx="12" cy="11.1" r="2.2" fill="currentColor" stroke="none" />
      <line x1="12" y1="2.5" x2="12" y2="8.9" strokeOpacity="0.45" />
      <line x1="19.5" y1="15.4" x2="13.9" y2="12.2" strokeOpacity="0.45" />
      <line x1="4.5" y1="15.4" x2="10.1" y2="12.2" strokeOpacity="0.45" />
    </svg>
  );
});

const WORKER_STATUS_LABEL: Readonly<Record<string, string>> = {
  working: "作业中",
  waiting: "待命",
  idle: "已完成",
  approval: "待批",
  review: "待审",
  done: "已完成",
  failed: "异常",
};

const MAX_GRAPH_WORKERS = 12;
const SIDEBAR_SWARM_MAX_INLINE = 6;
const SWARM_GRAPH_LABEL_MAX_VISUAL_UNITS = 10;
const SWARM_GRAPH_LABEL_CJK_UNIT = 1.65;
const GENERIC_WORKER_NAMES = new Set(["self", "agent", "subagent", "worker", "task", "default", "unnamed"]);

export interface ResolvedWorkerLabel {
  displayName: string;
  graphLabel: string;
  isGenericFallback: boolean;
}

/**
 * Truncates worker graph labels by visual width units (CJK/fullwidth = 1.65, ASCII = 1.0)
 * so 10-char ASCII handles stay intact while dense Chinese names stay compact (~5-6 glyphs)
 * and never collide with neighboring bee rings on 12-node hives.
 */
function formatSwarmGraphLabel(label: string): string {
  const chars = Array.from(label);
  let totalUnits = 0;
  for (const ch of chars) {
    totalUnits += ch.charCodeAt(0) > 0x7f ? SWARM_GRAPH_LABEL_CJK_UNIT : 1;
  }
  if (totalUnits <= SWARM_GRAPH_LABEL_MAX_VISUAL_UNITS) return label;

  let acc = 0;
  let out = "";
  const budget = SWARM_GRAPH_LABEL_MAX_VISUAL_UNITS - 1; // reserve 1 unit for ellipsis
  for (const ch of chars) {
    const u = ch.charCodeAt(0) > 0x7f ? SWARM_GRAPH_LABEL_CJK_UNIT : 1;
    if (acc + u > budget) break;
    out += ch;
    acc += u;
  }
  return out ? `${out}…` : `${chars[0] ?? ""}…`;
}

function formatWorkerCost(costUsd?: number): string {
  if (typeof costUsd !== "number" || !Number.isFinite(costUsd) || costUsd <= 0) return "";
  if (costUsd >= 1) return `$${costUsd.toFixed(2)}`;
  return `$${costUsd.toFixed(3)}`;
}

/**
 * Resolves a human-legible, non-duplicated worker display name.
 * Fixes the Antigravity `self` subagent wall where 6 workers all reported `rosterName: "self"`
 * while preserving genuine roster names like `ui-craft` or `watchdog` untouched.
 */
function stripWrappingQuotes(raw: string): string {
  return raw.trim().replace(/^["'“”‘’`]+|["'“”‘’`]+$/g, "").trim();
}

export function resolveDistinctWorkerName(
  worker: SwarmHiveWorkerSummary,
  sub: SubSession | undefined,
  index: number,
  nameCounts: ReadonlyMap<string, number>,
): { displayName: string; isGenericFallback: boolean } {
  const rawName = stripWrappingQuotes(worker.rosterName || "");
  const norm = rawName.toLowerCase();
  const isDuplicateOrGeneric = GENERIC_WORKER_NAMES.has(norm) || (nameCounts.get(norm) ?? 0) > 1;
  if (rawName && !isDuplicateOrGeneric) {
    return { displayName: rawName, isGenericFallback: false };
  }

  // Try extracting a meaningful distinct title from the sub-session title or headline
  const candidates = [
    sub?.title ? stripWrappingQuotes(sub.title) : "",
    worker.headline ? stripWrappingQuotes(worker.headline) : "",
    sub?.model ? stripWrappingQuotes(sub.model) : "",
  ].filter((c): c is string => Boolean(c && !GENERIC_WORKER_NAMES.has(c.toLowerCase())));

  if (candidates.length > 0) {
    const clean = candidates[0]!
      .replace(/^\[[^\]]+\]\s*/, "")
      .replace(/^(?:请|帮我|查看|执行|分析|检查|排查)/, "")
      .trim();
    const compact = clean.length > 14 ? `${clean.slice(0, 13)}…` : clean;
    if (compact && !GENERIC_WORKER_NAMES.has(compact.toLowerCase())) {
      return { displayName: compact, isGenericFallback: true };
    }
  }

  // Fall back to distinct numbered worker + short session suffix so every node in the mesh is identifiable
  const shortId = (worker.key.split(":").pop() || "").slice(-4);
  const roleHint = worker.roleLabel && worker.roleLabel !== "工蜂" ? worker.roleLabel : "工蜂";
  return {
    displayName: shortId ? `#${index + 1} ${roleHint} (${shortId})` : `#${index + 1} ${roleHint}`,
    isGenericFallback: true,
  };
}

/**
 * Two-pass collision-free label resolver for all workers in a Swarm Hive:
 * 1. Resolves each worker's best identity (genuine rosterName -> title -> headline -> model -> short key).
 * 2. Performs secondary deduplication over BOTH final display names AND truncated SVG graph labels,
 *    prefixing compact ordinals (`#1 ...`, `#2 ...`) whenever two workers would otherwise share a
 *    visible label (e.g. 7 `self` workers all running `gemini-4-neon`) so truncation never clips the index.
 */
export function resolveDistinctWorkerNameMap(
  workers: readonly SwarmHiveWorkerSummary[],
  subByKey: ReadonlyMap<string, SubSession>,
): Map<string, ResolvedWorkerLabel> {
  const rawCounts = new Map<string, number>();
  for (const w of workers) {
    const norm = (w.rosterName || "").trim().toLowerCase();
    rawCounts.set(norm, (rawCounts.get(norm) ?? 0) + 1);
  }

  const firstPass = workers.map((w, idx) => {
    const base = resolveDistinctWorkerName(w, subByKey.get(w.key), idx, rawCounts);
    const graphLabel = formatSwarmGraphLabel(base.displayName);
    return { worker: w, ...base, graphLabel };
  });

  const displayCounts = new Map<string, number>();
  const graphCounts = new Map<string, number>();
  for (const entry of firstPass) {
    const dKey = entry.displayName.toLowerCase();
    const gKey = entry.graphLabel.toLowerCase();
    displayCounts.set(dKey, (displayCounts.get(dKey) ?? 0) + 1);
    graphCounts.set(gKey, (graphCounts.get(gKey) ?? 0) + 1);
  }

  const seenByGroup = new Map<string, number>();
  const result = new Map<string, ResolvedWorkerLabel>();
  for (const entry of firstPass) {
    const dKey = entry.displayName.toLowerCase();
    const gKey = entry.graphLabel.toLowerCase();
    const displayCollides = (displayCounts.get(dKey) ?? 0) > 1;
    const graphCollides = (graphCounts.get(gKey) ?? 0) > 1;

    if (!displayCollides && !graphCollides) {
      result.set(entry.worker.key, {
        displayName: entry.displayName,
        graphLabel: entry.graphLabel,
        isGenericFallback: entry.isGenericFallback,
      });
      continue;
    }

    const groupKey = displayCollides ? `d:${dKey}` : `g:${gKey}`;
    const ordinal = (seenByGroup.get(groupKey) ?? 0) + 1;
    seenByGroup.set(groupKey, ordinal);

    const prefixedDisplay = displayCollides ? `#${ordinal} ${entry.displayName}` : entry.displayName;
    const prefixedGraph = formatSwarmGraphLabel(`#${ordinal} ${entry.displayName}`);
    result.set(entry.worker.key, {
      displayName: prefixedDisplay,
      graphLabel: prefixedGraph,
      isGenericFallback: true,
    });
  }
  return result;
}

/**
 * Observes `prefers-reduced-motion`, document visibility, and window focus so all mesh
 * honey-sparks and bee-hover motions pause immediately with zero background CPU drain.
 */
function useSwarmMotionActive(workingCount: number, hasMessagePulses: boolean): boolean {
  const [envState, setEnvState] = useState(() => {
    if (typeof window === "undefined" || typeof document === "undefined") {
      return { prefersReducedMotion: false, documentHidden: false, windowFocused: true };
    }
    const mq = typeof window.matchMedia === "function" ? window.matchMedia("(prefers-reduced-motion: reduce)") : null;
    return {
      prefersReducedMotion: Boolean(mq?.matches),
      documentHidden: Boolean(document.hidden),
      windowFocused: typeof document.hasFocus === "function" ? document.hasFocus() : true,
    };
  });

  useEffect(() => {
    if (typeof window === "undefined" || typeof document === "undefined") return;
    const mq = typeof window.matchMedia === "function" ? window.matchMedia("(prefers-reduced-motion: reduce)") : null;
    const sync = () => {
      setEnvState({
        prefersReducedMotion: Boolean(mq?.matches),
        documentHidden: Boolean(document.hidden),
        windowFocused: typeof document.hasFocus === "function" ? document.hasFocus() : true,
      });
    };
    const onBlur = () => setEnvState((prev) => ({ ...prev, windowFocused: false }));
    const onFocus = () => setEnvState((prev) => ({ ...prev, windowFocused: true, documentHidden: Boolean(document.hidden) }));
    document.addEventListener("visibilitychange", sync);
    window.addEventListener("blur", onBlur);
    window.addEventListener("focus", onFocus);
    mq?.addEventListener?.("change", sync);
    return () => {
      document.removeEventListener("visibilitychange", sync);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("focus", onFocus);
      mq?.removeEventListener?.("change", sync);
    };
  }, []);

  return shouldAnimateSwarmMesh({
    workingCount,
    prefersReducedMotion: envState.prefersReducedMotion,
    documentHidden: envState.documentHidden,
    windowFocused: envState.windowFocused,
    hasMessagePulses,
  });
}

/**
 * Interactive Peer-to-Peer Swarm Hive Mesh Network Graph (expanded by default when opening Swarm Hive).
 * Renders the central Queen (`蜂王`) + curved Queen<->Bee orchestration spokes + curved Bee<->Bee
 * peer collaboration chords with animated honey-spark pulses, hover spotlighting, and zero-clipping labels.
 */
const HoneycombTopologySvg = memo(function HoneycombTopologySvg({
  overview,
  subByKey,
  resolvedNames,
  peerSignals,
  messageSignals,
  hoveredKey,
  activeSubKey,
  onHover,
  onSelectKey,
}: {
  overview: SwarmHiveOverview;
  subByKey: ReadonlyMap<string, SubSession>;
  resolvedNames: ReadonlyMap<string, ResolvedWorkerLabel>;
  peerSignals?: readonly SwarmPeerSignal[];
  messageSignals?: readonly SwarmMessageSignal[];
  hoveredKey: string | null;
  activeSubKey?: string;
  onHover: (key: string | null) => void;
  onSelectKey: (key: string) => void;
}) {
  const svgUid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const shownWorkers = overview.workers.slice(0, MAX_GRAPH_WORKERS);
  const hiddenGraphCount = Math.max(0, overview.workers.length - shownWorkers.length);
  const n = shownWorkers.length;

  // Explicit radial dimensions (generous top/bottom/side clearance so 12 long CJK or ASCII labels never clip or cover rings)
  const width = 500;
  const height = shownWorkers.length > 6 ? 336 : 264;
  const rx = n > 6 ? 150 : 134;
  const ry = n > 6 ? 106 : 74;
  const queenX = width / 2;
  const queenY = height / 2;
  const queenArt = assetUrl("swarm/queen.webp");
  const workerArt = assetUrl("swarm/worker.webp");

  const topology = useMemo(
    () =>
      buildSwarmMeshTopology({
        workers: shownWorkers,
        subByKey,
        resolvedNames,
        peerSignals,
        messageSignals,
        dimensions: { width, height, queenX, queenY, rx, ry },
      }),
    [height, messageSignals, peerSignals, queenX, queenY, resolvedNames, rx, ry, shownWorkers, subByKey, width],
  );

  const motionActive = useSwarmMotionActive(overview.workingCount, topology.messagePulses.length > 0);
  const spotlightKey = hoveredKey || activeSubKey || null;
  const spotlightPeers = useMemo(
    () => (spotlightKey ? topology.connectedPeersByKey.get(spotlightKey) ?? null : null),
    [spotlightKey, topology.connectedPeersByKey],
  );

  const activeWorker = useMemo(() => {
    const targetKey = hoveredKey || activeSubKey;
    return targetKey ? overview.workers.find((w) => w.key === targetKey) ?? null : null;
  }, [activeSubKey, hoveredKey, overview.workers]);

  const activeSub = activeWorker ? subByKey.get(activeWorker.key) : undefined;
  const activePeerCount = activeWorker ? topology.connectedPeersByKey.get(activeWorker.key)?.size ?? 0 : 0;
  const activeMetaStr = useMemo(() => {
    if (!activeSub && !activeWorker) return "";
    const steps = activeSub?.steps ?? activeWorker?.steps;
    const cost = formatWorkerCost(activeSub?.costUsd ?? activeWorker?.costUsd);
    const parts: string[] = [];
    if (steps) parts.push(`${steps} 步`);
    if (cost) parts.push(cost);
    return parts.join(" · ");
  }, [activeSub, activeWorker]);

  return (
    <div
      className={`swarm-graph-wrap is-mesh${spotlightKey ? " is-spotlight" : ""}${motionActive ? " is-motion-live" : " is-motion-paused"}`}
      data-testid="swarm-hive-graph"
      data-motion-paused={motionActive ? "false" : "true"}
      data-peer-edges={topology.totalPeerEdgeCount}
      data-active-peer-edges={topology.activePeerEdgeCount}
      data-message-pulses={topology.messagePulses.length}
    >
      <svg
        className="swarm-graph-svg"
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label={`Antigravity 工蜂网状拓扑：${overview.workingCount} 作业 / ${overview.totalCount} 工蜂 / ${topology.totalPeerEdgeCount} 条蜂间联调`}
      >
        <defs>
          <pattern
            id={`${svgUid}-hex-pat`}
            width="28"
            height="24.2"
            patternUnits="userSpaceOnUse"
          >
            <polygon
              points="14,1 26,7.5 26,17.2 14,23.5 2,17.2 2,7.5"
              className="swarm-hive-bg-hex"
            />
          </pattern>
          <radialGradient id={`${svgUid}-hex-fade`} cx="50%" cy="48%" r="48%">
            <stop offset="0%" stopColor="white" stopOpacity="0.9" />
            <stop offset="65%" stopColor="white" stopOpacity="0.35" />
            <stop offset="100%" stopColor="white" stopOpacity="0" />
          </radialGradient>
          <mask id={`${svgUid}-hex-mask`}>
            <rect x="0" y="0" width={width} height={height} fill={`url(#${svgUid}-hex-fade)`} />
          </mask>
          <clipPath id={`${svgUid}-queen-clip`}>
            <circle cx={0} cy={0} r={22} />
          </clipPath>
          <clipPath id={`${svgUid}-worker-clip`}>
            <circle cx={0} cy={0} r={14.5} />
          </clipPath>
        </defs>

        {/* Subtle radial honeycomb backdrop inside hive */}
        <rect
          x="0"
          y="0"
          width={width}
          height={height}
          fill={`url(#${svgUid}-hex-pat)`}
          mask={`url(#${svgUid}-hex-mask)`}
          pointerEvents="none"
        />

        {/* Layer 1: Curved Bee <-> Bee peer-to-peer collaboration chords */}
        <g className="swarm-mesh-peer-layer" data-testid="swarm-peer-edge-layer">
          {topology.peerEdges.map((edge) => {
            const isHot = spotlightKey !== null && (edge.fromKey === spotlightKey || edge.toKey === spotlightKey);
            const isDimmed = spotlightKey !== null && !isHot;
            return (
              <path
                key={edge.id}
                d={edge.pathD}
                data-edge-kind="peer"
                data-edge-activity={edge.activity}
                data-edge-reason={edge.reason}
                data-from={edge.fromKey}
                data-to={edge.toKey}
                className={`swarm-graph-mesh-edge activity-${edge.activity} reason-${edge.reason}${edge.isRingEdge ? " is-ring" : " is-chord"}${isHot ? " is-hot" : ""}${isDimmed ? " is-dimmed" : ""}`}
              />
            );
          })}
        </g>

        {/* Layer 2: Curved Queen <-> Worker orchestration spokes (calm structural lines; no fake perpetual flow) */}
        <g className="swarm-mesh-queen-layer" data-testid="swarm-queen-edge-layer">
          {topology.queenEdges.map((edge) => {
            const isHot = spotlightKey === edge.workerKey;
            const isDimmed = spotlightKey !== null && !isHot;
            const isWorking = edge.activity === "queen-active";
            return (
              <path
                key={edge.id}
                d={edge.pathD}
                data-edge-kind="queen"
                data-edge-activity={edge.activity}
                data-has-spark={edge.hasSpark ? "true" : "false"}
                data-to={edge.workerKey}
                className={`swarm-graph-edge activity-${edge.activity} status-${isWorking ? "working" : "idle"}${edge.hasSpark ? " has-message" : ""}${isHot ? " is-hot" : ""}${isDimmed ? " is-dimmed" : ""}`}
              />
            );
          })}
        </g>

        {/* Layer 3: Real message-driven directional flights (A -> B, one-shot keyed by immutable pulse.id; ZERO fake idle traffic) */}
        {motionActive && topology.messagePulses.length > 0 ? (
          <g className="swarm-mesh-spark-layer" data-testid="swarm-spark-layer" aria-hidden="true">
            {topology.messagePulses.map((pulse) => {
              const isHot =
                spotlightKey !== null &&
                (pulse.fromKey === spotlightKey || pulse.toKey === spotlightKey);
              const isDimmed = spotlightKey !== null && !isHot;
              const dirCls = pulse.direction === "bee-to-bee" ? " is-peer" : " is-queen";
              const pulseStyle = {
                "--spark-dur": `${pulse.durationSec}s`,
                "--spark-delay": `${pulse.delaySec}s`,
              } as CSSProperties;
              return (
                <g
                  key={pulse.id}
                  className="swarm-msg-pulse-group"
                  data-testid="swarm-message-pulse"
                  data-pulse-id={pulse.id}
                  data-pulse-from={pulse.fromKey}
                  data-pulse-to={pulse.toKey}
                  data-pulse-direction={pulse.direction}
                  data-pulse-kind={pulse.kind}
                >
                  <path
                    d={pulse.pathD}
                    pathLength={100}
                    style={pulseStyle}
                    className={`swarm-spark-trail is-message-flight${dirCls}${isHot ? " is-hot" : ""}${isDimmed ? " is-dimmed" : ""}`}
                  />
                  <path
                    d={pulse.pathD}
                    pathLength={100}
                    style={pulseStyle}
                    className={`swarm-spark-packet is-message-flight${dirCls}${isHot ? " is-hot" : ""}${isDimmed ? " is-dimmed" : ""}`}
                  />
                  <g transform={`translate(${pulse.toX}, ${pulse.toY})`}>
                    <circle
                      cx={0}
                      cy={0}
                      r={pulse.toKey === SWARM_QUEEN_KEY ? 26 : 18.5}
                      style={pulseStyle}
                      className={`swarm-msg-arrival${dirCls}${isHot ? " is-hot" : ""}${isDimmed ? " is-dimmed" : ""}`}
                    />
                  </g>
                </g>
              );
            })}
          </g>
        ) : null}

        {/* Layer 4: Central Queen Node (SVG local origin (0,0) via translate -> 100% concentric in all engines) */}
        <g
          transform={`translate(${queenX}, ${queenY})`}
          className={`swarm-graph-queen${overview.workingCount > 0 ? " is-live" : ""}`}
        >
          <circle cx={0} cy={0} r={30} className="swarm-queen-orbit" />
          <circle cx={0} cy={0} r={26.5} className="swarm-queen-halo" />
          <circle cx={0} cy={0} r={23.5} className="swarm-queen-ring" />
          <image
            href={queenArt}
            x={-22}
            y={-22}
            width={44}
            height={44}
            clipPath={`url(#${svgUid}-queen-clip)`}
            preserveAspectRatio="xMidYMid slice"
          />
          <rect x={-18} y={20} width={36} height={14} rx={7} className="swarm-queen-pill-bg" />
          <text x={0} y={30} textAnchor="middle" className="swarm-hex-txt is-queen">
            蜂王
          </text>
        </g>

        {/* Layer 5: Expressive Live Worker Bee Nodes (local origin (0,0) via translate + always-mounted halo + separated bob/scale) */}
        {topology.nodes.map((node) => {
          const { worker, x, y } = node;
          const isHot = spotlightKey === worker.key;
          const isPeerLinked = Boolean(spotlightPeers?.has(worker.key));
          const isDimmed = spotlightKey !== null && !isHot && !isPeerLinked;
          const labelInfo = resolvedNames.get(worker.key);
          const rawLabel = labelInfo?.displayName || worker.rosterName;
          const shortName = labelInfo?.graphLabel || formatSwarmGraphLabel(rawLabel);
          const bobStyle = {
            "--bee-bob-dur": `${node.bobDurationSec}s`,
            "--bee-bob-delay": `${node.bobDelaySec}s`,
          } as CSSProperties;
          const haloStyle = {
            "--bee-bob-delay": `${node.bobDelaySec}s`,
          } as CSSProperties;

          return (
            <g
              key={worker.key}
              data-worker-key={worker.key}
              className={`swarm-graph-worker status-${worker.status}${isHot ? " is-hot" : ""}${isPeerLinked ? " is-peer-linked" : ""}${isDimmed ? " is-dimmed" : ""}`}
              tabIndex={0}
              role="button"
              aria-label={`工蜂 ${rawLabel}（${worker.roleLabel} · ${WORKER_STATUS_LABEL[worker.status] ?? worker.status}）`}
              onMouseEnter={() => onHover(worker.key)}
              onMouseLeave={() => onHover(null)}
              onFocus={() => onHover(worker.key)}
              onBlur={() => onHover(null)}
              onClick={() => onSelectKey(worker.key)}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  onSelectKey(worker.key);
                }
              }}
            >
              <g transform={`translate(${x}, ${y})`}>
                {/* Rock-steady hit anchor (r=23) keeps pointer/hover geometry 100% stable */}
                <circle cx={0} cy={0} r={23} className="swarm-worker-hit" />
                <g className="swarm-worker-bob" style={bobStyle}>
                  <g className="swarm-worker-scale">
                    {/* Always mounted at local (0,0) so WebKit/Chromium SVG scale & halo stay 100% concentric */}
                    <circle cx={0} cy={0} r={18.5} className="swarm-worker-halo" style={haloStyle} />
                    <circle cx={0} cy={0} r={16} className="swarm-worker-ring" />
                    <image
                      href={workerArt}
                      x={-14.5}
                      y={-14.5}
                      width={29}
                      height={29}
                      clipPath={`url(#${svgUid}-worker-clip)`}
                      preserveAspectRatio="xMidYMid slice"
                    />
                    <circle cx={11} cy={-11} r={4} className={`swarm-worker-pulse status-${worker.status}`} />
                  </g>
                </g>
              </g>
              <text x={node.labelX} y={node.labelY} textAnchor={node.labelAnchor} className="swarm-hex-name">
                {shortName}
              </text>
            </g>
          );
        })}
      </svg>

      {activeWorker ? (
        <div className="swarm-graph-caption" data-testid="swarm-graph-spotlight-pill">
          <span className={`swarm-hive-dot status-${activeWorker.status}`} aria-hidden="true" />
          <strong className="truncate">{resolvedNames.get(activeWorker.key)?.displayName ?? activeWorker.rosterName}</strong>
          <span className="swarm-graph-cap-role">{activeWorker.roleLabel}</span>
          <span className="swarm-graph-cap-state">{WORKER_STATUS_LABEL[activeWorker.status] ?? activeWorker.status}</span>
          {activePeerCount > 0 ? (
            <span className="swarm-graph-cap-peer">联调 {activePeerCount} 蜂</span>
          ) : null}
          {activeMetaStr ? <span className="swarm-graph-cap-meta mono num">{activeMetaStr}</span> : null}
          {activeWorker.headline && !activeMetaStr ? (
            <span className="swarm-graph-cap-hl truncate">· {activeWorker.headline}</span>
          ) : null}
          {hiddenGraphCount > 0 ? (
            <span className="swarm-graph-cap-role" data-testid="swarm-graph-overflow-note">
              +{hiddenGraphCount} 名见下表
            </span>
          ) : null}
        </div>
      ) : (
        <div className="swarm-graph-caption is-hint">
          <span>
            {hiddenGraphCount > 0
              ? `图中展示前 ${shownWorkers.length} 名 · 另有 ${hiddenGraphCount} 名见下方列表`
              : topology.totalPeerEdgeCount > 0
                ? `蜂王协同 ${overview.totalCount} 名工蜂 · ${topology.totalPeerEdgeCount} 条蜂间联调 · 点击任意节点直达对话`
                : `蜂王协同 ${overview.totalCount} 名工蜂 · 点击任意节点直达对话`}
          </span>
        </div>
      )}
    </div>
  );
});

export interface SwarmHiveMapStripProps {
  overview: SwarmHiveOverview;
  items: readonly SubSession[];
  /** Coordinator agent key used to subscribe automatically to real Swarm board/tool message signals. */
  agentKey?: string;
  activeSubKey?: string;
  /** Optional explicit peer/board exchange signals for higher-confidence Bee<->Bee edges. */
  peerSignals?: readonly SwarmPeerSignal[];
  /** Optional explicit real message signals (overrides store subscription when provided, e.g. tests). */
  messageSignals?: readonly SwarmMessageSignal[];
  /** When true (used by all live Swarm Hive popovers/panels), opens with the interactive mesh network graph expanded immediately. */
  defaultShowGraph?: boolean;
  onSelectWorker: (sub: SubSession) => void;
  onOpenWorkerAside?: (sub: SubSession) => void;
  onMentionWorker?: (rosterName: string) => void;
}

/**
 * Antigravity Swarm Hive Inspector:
 * Opens directly with the interactive Peer-to-Peer Swarm Hive Mesh Graph expanded when `defaultShowGraph` is true,
 * paired with a clean distinct-named worker roster underneath (zero duplicate `@self` clutter).
 */
export const SwarmHiveMapStrip = memo(function SwarmHiveMapStrip({
  overview,
  items,
  agentKey,
  activeSubKey,
  peerSignals,
  messageSignals,
  defaultShowGraph = false,
  onSelectWorker,
  onOpenWorkerAside,
  onMentionWorker,
}: SwarmHiveMapStripProps) {
  const [hoveredKey, setHoveredKey] = useState<string | null>(null);
  const [showGraph, setShowGraph] = useState(defaultShowGraph);
  const subscribedMessageSignals = useSwarmMessageSignals(agentKey);
  const effectiveMessageSignals = messageSignals ?? subscribedMessageSignals;

  const subByKey = useMemo(() => new Map(items.map((s) => [s.key, s])), [items]);
  const resolvedNames = useMemo(
    () => resolveDistinctWorkerNameMap(overview.workers, subByKey),
    [overview.workers, subByKey],
  );

  if (!overview.isSwarmHive || items.length === 0) return null;

  const workingWorkers = overview.workers.filter((w) => w.status === "working");
  const restingWorkers = overview.workers.filter((w) => w.status !== "working");
  const hasBothGroups = workingWorkers.length > 0 && restingWorkers.length > 0;

  const selectByKey = (key: string) => {
    const sub = subByKey.get(key);
    if (sub) onSelectWorker(sub);
  };

  const renderRosterRow = (w: SwarmHiveWorkerSummary) => {
    const sub = subByKey.get(w.key);
    if (!sub) return null;
    const isCurrent = w.key === activeSubKey;
    const isHovered = w.key === hoveredKey;
    const costStr = formatWorkerCost(sub.costUsd);
    const metaParts: string[] = [];
    if (sub.steps) metaParts.push(`${sub.steps} 步`);
    if (costStr) metaParts.push(costStr);
    const metaStr = metaParts.join(" · ");
    const nameInfo = resolvedNames.get(w.key);
    const displayName = nameInfo?.displayName || w.rosterName;
    const displayHandle = nameInfo?.isGenericFallback ? displayName : `@${displayName}`;

    return (
      <div
        key={w.key}
        className={`swarm-roster-row status-${w.status}${isCurrent ? " is-current" : ""}${isHovered ? " is-hovered" : ""}`}
        data-testid="swarm-hive-worker-node"
        onMouseEnter={() => setHoveredKey(w.key)}
        onMouseLeave={() => setHoveredKey(null)}
      >
        <button
          type="button"
          className="swarm-roster-main"
          title={`进入工蜂 ${displayHandle} 对话`}
          onClick={() => onSelectWorker(sub)}
        >
          <span className="swarm-roster-avatar-wrap" aria-hidden="true">
            <img src={assetUrl("swarm/worker.webp")} alt="" width={18} height={18} className="swarm-roster-avatar" />
            <span className={`swarm-hive-dot status-${w.status}`} />
          </span>
          <div className="swarm-roster-body">
            <div className="swarm-roster-line1">
              <span className="swarm-roster-name mono truncate">{displayHandle}</span>
              <span className="swarm-roster-role">{w.roleLabel}</span>
              {metaStr ? <span className="swarm-roster-meta mono num">{metaStr}</span> : null}
            </div>
            {w.headline && w.headline !== displayName && w.headline !== w.rosterName ? (
              <div className="swarm-roster-headline truncate">{w.headline}</div>
            ) : null}
          </div>
        </button>

        <div className="swarm-roster-actions">
          {onOpenWorkerAside ? (
            <button
              type="button"
              className="swarm-act-btn"
              title={`右侧分屏打开 ${displayHandle}`}
              aria-label={`分屏打开 ${displayName}`}
              onClick={() => onOpenWorkerAside(sub)}
            >
              <Columns2 size={11} />
            </button>
          ) : null}
          {onMentionWorker && !nameInfo?.isGenericFallback ? (
            <button
              type="button"
              className="swarm-act-btn is-mention"
              title={`在输入框 @${w.rosterName}`}
              aria-label={`呼叫 ${w.rosterName}`}
              onClick={() => onMentionWorker(w.rosterName)}
            >
              <AtSign size={11} />
            </button>
          ) : null}
        </div>
      </div>
    );
  };

  return (
    <div className="swarm-roster-panel" data-testid="swarm-hive-map" role="group" aria-label="Antigravity 工蜂群列表">
      <div className="swarm-roster-head">
        <span className="swarm-roster-coord">
          <img src={assetUrl("swarm/queen.webp")} alt="" width={18} height={18} className="swarm-roster-avatar is-queen" aria-hidden="true" />
          <SwarmHexIcon size={12} className="swarm-coord-hex" />
          <span>{overview.coordinatorLabel}</span>
        </span>
        <span className="swarm-roster-summary mono num">
          {overview.workingCount > 0 ? `${overview.workingCount} 作业` : ""}
          {overview.workingCount > 0 && restingWorkers.length > 0 ? " · " : ""}
          {restingWorkers.length > 0
            ? `${restingWorkers.length} ${restingWorkers.some((w) => w.status === "waiting" || w.status === "approval" || w.status === "review") ? "待命" : "已完成"}`
            : ""}
        </span>
        <button
          type="button"
          className={`swarm-roster-topo-btn${showGraph ? " is-on" : ""}`}
          data-testid="swarm-roster-topo-toggle"
          aria-pressed={showGraph}
          title={showGraph ? "收起网状拓扑图" : "展开网状拓扑图"}
          onClick={() => setShowGraph((v) => !v)}
        >
          <GitBranch size={11} />
          <span>网状图</span>
        </button>
      </div>

      {showGraph ? (
        <HoneycombTopologySvg
          overview={overview}
          subByKey={subByKey}
          resolvedNames={resolvedNames}
          peerSignals={peerSignals}
          messageSignals={effectiveMessageSignals}
          hoveredKey={hoveredKey}
          activeSubKey={activeSubKey}
          onHover={setHoveredKey}
          onSelectKey={selectByKey}
        />
      ) : null}

      <div className="swarm-roster-list">
        {hasBothGroups ? (
          <>
            <div className="swarm-roster-group-hd">
              <span>作业中</span>
              <span className="mono num">{workingWorkers.length}</span>
            </div>
            {workingWorkers.map(renderRosterRow)}
            <div className="swarm-roster-group-hd">
              <span>待命 / 已完成</span>
              <span className="mono num">{restingWorkers.length}</span>
            </div>
            {restingWorkers.map(renderRosterRow)}
          </>
        ) : (
          overview.workers.map(renderRosterRow)
        )}
      </div>
    </div>
  );
});

export interface SidebarSwarmTreeProps {
  overview: SwarmHiveOverview;
  items: readonly SubSession[];
  loading: boolean;
  totalCount: number;
  onSelectWorker: (sub: SubSession, aside: boolean) => void;
  onOpenAll: () => void;
}

/**
 * Architectural nested Swarm Worker tree rendered directly underneath an Antigravity
 * coordinator row inside the main Sidebar Agent list.
 */
export const SidebarSwarmTree = memo(function SidebarSwarmTree({ overview, items, loading, totalCount, onSelectWorker, onOpenAll }: SidebarSwarmTreeProps) {
  const isHive = overview.isSwarmHive;
  const subByKey = new Map(items.map((s) => [s.key, s]));
  const ordered = [
    ...overview.workers.filter((w) => w.status === "working"),
    ...overview.workers.filter((w) => w.status !== "working"),
  ];
  const resolvedNames = resolveDistinctWorkerNameMap(ordered, subByKey);
  const visible = ordered.slice(0, SIDEBAR_SWARM_MAX_INLINE);
  const hiddenCount = Math.max(0, Math.max(totalCount, ordered.length) - visible.length);

  return (
    <div className="v3-swarm-tree" data-testid="sidebar-swarm-tree" role="group" aria-label={isHive ? "工蜂群成员列表" : "子 Agent 列表"}>
      {loading && items.length === 0 ? (
        <div className="v3-swarm-tree-notice">
          <span className="act-spin" aria-hidden="true" />
          <span>{isHive ? "加载工蜂列表…" : "加载子 Agent 列表…"}</span>
        </div>
      ) : visible.length === 0 ? (
        <div className="v3-swarm-tree-notice">{isHive ? "暂无工蜂记录" : "暂无子 Agent 记录"}</div>
      ) : (
        <>
          {visible.map((w) => {
            const sub = subByKey.get(w.key);
            if (!sub) return null;
            const info = resolvedNames.get(w.key) ?? {
              displayName: w.rosterName,
              graphLabel: formatSwarmGraphLabel(w.rosterName),
              isGenericFallback: false,
            };
            const isSwarmRow = isHive && w.kind !== "subagent";
            const labelText = isSwarmRow && !info.isGenericFallback ? `@${info.displayName}` : info.displayName;
            return (
              <div key={w.key} className="v3-swarm-tree-item" data-testid={isSwarmRow ? "sidebar-swarm-worker" : "sidebar-subagent-row"}>
                <button
                  type="button"
                  className={`v3-swarm-tree-btn status-${w.status}`}
                  title={`${labelText}（${w.roleLabel}）${w.headline ? ` · ${w.headline}` : ""}\n点击打开 · Option+点击分屏`}
                  onClick={(e) => {
                    e.stopPropagation();
                    onSelectWorker(sub, e.altKey);
                  }}
                >
                  <span className={`swarm-hive-dot status-${w.status}`} aria-hidden="true" />
                  <span className="v3-swarm-tree-name mono truncate">{labelText}</span>
                  <span className="v3-swarm-tree-role">{w.roleLabel}</span>
                </button>
                <button
                  type="button"
                  className="v3-swarm-tree-split"
                  title={`右侧分屏打开 ${labelText}`}
                  aria-label={`分屏打开 ${info.displayName}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    onSelectWorker(sub, true);
                  }}
                >
                  <Columns2 size={10.5} />
                </button>
              </div>
            );
          })}
          {hiddenCount > 0 ? (
            <button
              type="button"
              className="v3-swarm-tree-more"
              onClick={(e) => {
                e.stopPropagation();
                onOpenAll();
              }}
            >
              {isHive ? (overview.hasMixedSubagents ? `查看其余 ${hiddenCount} 项` : `查看其余 ${hiddenCount} 只工蜂`) : `查看其余 ${hiddenCount} 个子 Agent`}
            </button>
          ) : null}
        </>
      )}
    </div>
  );
});
