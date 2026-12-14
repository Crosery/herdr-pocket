import { memo, useId, useMemo, useState } from "react";
import { AtSign, Columns2, GitBranch } from "lucide-react";
import type { SubSession, SwarmHiveOverview, SwarmHiveWorkerSummary } from "@herdr-pocket/protocol";
import { assetUrl } from "../../lib/bridge";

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
  idle: "待命",
  approval: "待批",
  review: "待审",
  done: "完成",
  failed: "异常",
};

const MAX_GRAPH_WORKERS = 12;
const SIDEBAR_SWARM_MAX_INLINE = 6;
const SWARM_GRAPH_LABEL_MAX_CHARS = 10;
const GENERIC_WORKER_NAMES = new Set(["self", "agent", "subagent", "worker", "task", "default", "unnamed"]);

export interface ResolvedWorkerLabel {
  displayName: string;
  graphLabel: string;
  isGenericFallback: boolean;
}

function formatSwarmGraphLabel(label: string): string {
  return label.length > SWARM_GRAPH_LABEL_MAX_CHARS
    ? `${label.slice(0, SWARM_GRAPH_LABEL_MAX_CHARS - 1)}…`
    : label;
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
 * Interactive Queen-to-Workers Hub & Mesh Network Graph (expanded by default when opening Swarm Hive).
 * Renders the Queen (`蜂王`) at center with distinct radially arranged Worker nodes, directed links,
 * sibling coordination mesh lines, and crisp readable names + roles (zero duplicate `self` labels).
 */
const HoneycombTopologySvg = memo(function HoneycombTopologySvg({
  overview,
  resolvedNames,
  hoveredKey,
  activeSubKey,
  onHover,
  onSelectKey,
}: {
  overview: SwarmHiveOverview;
  resolvedNames: ReadonlyMap<string, ResolvedWorkerLabel>;
  hoveredKey: string | null;
  activeSubKey?: string;
  onHover: (key: string | null) => void;
  onSelectKey: (key: string) => void;
}) {
  const svgUid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const shownWorkers = overview.workers.slice(0, MAX_GRAPH_WORKERS);
  const hiddenGraphCount = Math.max(0, overview.workers.length - shownWorkers.length);
  const width = 388;
  const height = shownWorkers.length > 6 ? 244 : 212;
  const queenX = width / 2;
  const queenY = height / 2;
  const queenArt = assetUrl("swarm/queen.webp");
  const workerArt = assetUrl("swarm/worker.webp");

  const nodes = useMemo(() => {
    const n = shownWorkers.length;
    if (n === 0) return [];
    const rx = n > 6 ? 136 : 128;
    const ry = n > 6 ? 78 : 66;
    return shownWorkers.map((w, idx) => {
      const angle = -Math.PI / 2 + (2 * Math.PI * idx) / n;
      const x = queenX + Math.cos(angle) * rx;
      const y = queenY + Math.sin(angle) * ry;
      return { worker: w, x, y, angle };
    });
  }, [queenX, queenY, shownWorkers]);

  const activeWorker = useMemo(() => {
    const targetKey = hoveredKey || activeSubKey;
    return targetKey ? overview.workers.find((w) => w.key === targetKey) ?? null : null;
  }, [activeSubKey, hoveredKey, overview.workers]);

  return (
    <div className="swarm-graph-wrap is-mesh" data-testid="swarm-hive-graph">
      <svg
        className="swarm-graph-svg"
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label={`Antigravity 工蜂网状拓扑：${overview.workingCount} 作业 / ${overview.totalCount} 工蜂`}
      >
        <defs>
          <clipPath id={`${svgUid}-queen-clip`}>
            <circle cx={queenX} cy={queenY} r={22} />
          </clipPath>
          {nodes.map(({ worker, x, y }, idx) => (
            <clipPath key={`clip-${worker.key}`} id={`${svgUid}-w-${idx}`}>
              <circle cx={x} cy={y} r={14.5} />
            </clipPath>
          ))}
        </defs>
        {/* Subtle outer mesh ring connecting adjacent workers */}
        {nodes.length >= 3
          ? nodes.map((node, idx) => {
              const next = nodes[(idx + 1) % nodes.length]!;
              return (
                <line
                  key={`mesh-${node.worker.key}-${next.worker.key}`}
                  x1={node.x}
                  y1={node.y}
                  x2={next.x}
                  y2={next.y}
                  className="swarm-graph-mesh-edge"
                />
              );
            })
          : null}

        {/* Directed Queen -> Worker edges */}
        {nodes.map(({ worker, x, y }) => {
          const isHot = hoveredKey === worker.key || activeSubKey === worker.key;
          const isWorking = worker.status === "working";
          const midX = (queenX + x) * 0.5;
          const midY = (queenY + y) * 0.5;
          return (
            <path
              key={`edge-${worker.key}`}
              d={`M ${queenX} ${queenY} Q ${midX} ${midY} ${x} ${y}`}
              className={`swarm-graph-edge status-${worker.status}${isHot ? " is-hot" : ""}${isWorking ? " is-flow" : ""}`}
            />
          );
        })}

        {/* Central Queen Node (Herdr Pocket brand-style pastel Queen Bee sticker) */}
        <g className={`swarm-graph-queen${overview.workingCount > 0 ? " is-live" : ""}`}>
          <circle cx={queenX} cy={queenY} r={27} className="swarm-queen-halo" />
          <circle cx={queenX} cy={queenY} r={23.5} className="swarm-queen-ring" />
          <image
            href={queenArt}
            x={queenX - 22}
            y={queenY - 22}
            width={44}
            height={44}
            clipPath={`url(#${svgUid}-queen-clip)`}
            preserveAspectRatio="xMidYMid slice"
          />
          <rect x={queenX - 18} y={queenY + 20} width={36} height={14} rx={7} className="swarm-queen-pill-bg" />
          <text x={queenX} y={queenY + 30} textAnchor="middle" className="swarm-hex-txt is-queen">
            蜂王
          </text>
        </g>

        {/* Distinct Worker Nodes (matching pastel Worker Bee stickers) */}
        {nodes.map(({ worker, x, y }, idx) => {
          const isHot = hoveredKey === worker.key || activeSubKey === worker.key;
          const labelInfo = resolvedNames.get(worker.key);
          const rawLabel = labelInfo?.displayName || worker.rosterName;
          const shortName = labelInfo?.graphLabel || formatSwarmGraphLabel(rawLabel);
          const placeAbove = y < queenY - 30;
          const labelY = placeAbove ? y - 20 : y + 27;
          const r = isHot ? 16 : 14.5;
          return (
            <g
              key={worker.key}
              className={`swarm-graph-worker status-${worker.status}${isHot ? " is-hot" : ""}`}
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
              <circle cx={x} cy={y} r={r + 1.5} className="swarm-worker-ring" />
              <image
                href={workerArt}
                x={x - 14.5}
                y={y - 14.5}
                width={29}
                height={29}
                clipPath={`url(#${svgUid}-w-${idx})`}
                preserveAspectRatio="xMidYMid slice"
              />
              <circle cx={x + 11} cy={y - 11} r={4} className={`swarm-worker-pulse status-${worker.status}`} />
              <text x={x} y={labelY} textAnchor="middle" className="swarm-hex-name">
                {shortName}
              </text>
            </g>
          );
        })}
      </svg>

      {activeWorker ? (
        <div className="swarm-graph-caption">
          <span className={`swarm-hive-dot status-${activeWorker.status}`} aria-hidden="true" />
          <strong className="truncate">{resolvedNames.get(activeWorker.key)?.displayName ?? activeWorker.rosterName}</strong>
          <span className="swarm-graph-cap-role">{activeWorker.roleLabel}</span>
          <span className="swarm-graph-cap-state">{WORKER_STATUS_LABEL[activeWorker.status] ?? activeWorker.status}</span>
          {activeWorker.headline ? <span className="swarm-graph-cap-hl truncate">· {activeWorker.headline}</span> : null}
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
  activeSubKey?: string;
  /** When true (used by all live Swarm Hive popovers/panels), opens with the interactive mesh network graph expanded immediately. */
  defaultShowGraph?: boolean;
  onSelectWorker: (sub: SubSession) => void;
  onOpenWorkerAside?: (sub: SubSession) => void;
  onMentionWorker?: (rosterName: string) => void;
}

/**
 * Antigravity Swarm Hive Inspector:
 * Opens directly with the interactive Queen-to-Workers Mesh Network Graph expanded when `defaultShowGraph` is true,
 * paired with a clean distinct-named worker roster underneath (zero duplicate `@self` clutter).
 */
export const SwarmHiveMapStrip = memo(function SwarmHiveMapStrip({
  overview,
  items,
  activeSubKey,
  defaultShowGraph = false,
  onSelectWorker,
  onOpenWorkerAside,
  onMentionWorker,
}: SwarmHiveMapStripProps) {
  const [hoveredKey, setHoveredKey] = useState<string | null>(null);
  const [showGraph, setShowGraph] = useState(defaultShowGraph);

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
          {restingWorkers.length > 0 ? `${restingWorkers.length} 待命` : ""}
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
          resolvedNames={resolvedNames}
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
export const SidebarSwarmTree = memo(function SidebarSwarmTree({
  overview,
  items,
  loading,
  totalCount,
  onSelectWorker,
  onOpenAll,
}: SidebarSwarmTreeProps) {
  const subByKey = new Map(items.map((s) => [s.key, s]));
  const ordered = [
    ...overview.workers.filter((w) => w.status === "working"),
    ...overview.workers.filter((w) => w.status !== "working"),
  ];
  const resolvedNames = resolveDistinctWorkerNameMap(ordered, subByKey);
  const visible = ordered.slice(0, SIDEBAR_SWARM_MAX_INLINE);
  const hiddenCount = Math.max(0, Math.max(totalCount, ordered.length) - visible.length);

  return (
    <div className="v3-swarm-tree" data-testid="sidebar-swarm-tree" role="group" aria-label="工蜂群成员列表">
      {loading && items.length === 0 ? (
        <div className="v3-swarm-tree-notice">
          <span className="act-spin" aria-hidden="true" />
          <span>加载工蜂列表…</span>
        </div>
      ) : visible.length === 0 ? (
        <div className="v3-swarm-tree-notice">暂无工蜂记录</div>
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
            const labelText = overview.isSwarmHive && !info.isGenericFallback ? `@${info.displayName}` : info.displayName;
            return (
              <div key={w.key} className="v3-swarm-tree-item" data-testid="sidebar-swarm-worker">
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
              查看其余 {hiddenCount} 只工蜂
            </button>
          ) : null}
        </>
      )}
    </div>
  );
});
