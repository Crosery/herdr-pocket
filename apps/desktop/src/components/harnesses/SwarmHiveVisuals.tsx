import { memo, useMemo, useState } from "react";
import { AtSign, Columns2, GitBranch } from "lucide-react";
import type { SubSession, SwarmHiveOverview, SwarmHiveWorkerSummary } from "@herdr-pocket/protocol";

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

const MAX_GRAPH_WORKERS = 8;
const SIDEBAR_SWARM_MAX_INLINE = 6;

function formatWorkerCost(costUsd?: number): string {
  if (typeof costUsd !== "number" || !Number.isFinite(costUsd) || costUsd <= 0) return "";
  if (costUsd >= 1) return `$${costUsd.toFixed(2)}`;
  return `$${costUsd.toFixed(3)}`;
}

/** Generates SVG polygon points for a regular hexagon centered at (cx, cy). */
function hexPoints(cx: number, cy: number, r: number): string {
  const pts: string[] = [];
  for (let i = 0; i < 6; i += 1) {
    const angle = (Math.PI / 180) * (60 * i - 30);
    pts.push(`${(cx + r * Math.cos(angle)).toFixed(1)},${(cy + r * Math.sin(angle)).toFixed(1)}`);
  }
  return pts.join(" ");
}

/**
 * Restrained optional Star-Topology SVG revealed only on explicit click of the
 * `拓扑` toggle inside the Swarm Roster view (never forced open above lists or chats).
 */
const HoneycombTopologySvg = memo(function HoneycombTopologySvg({
  overview,
  hoveredKey,
  activeSubKey,
  onHover,
  onSelectKey,
}: {
  overview: SwarmHiveOverview;
  hoveredKey: string | null;
  activeSubKey?: string;
  onHover: (key: string | null) => void;
  onSelectKey: (key: string) => void;
}) {
  const shownWorkers = overview.workers.slice(0, MAX_GRAPH_WORKERS);
  const width = 340;
  const height = shownWorkers.length > 4 ? 116 : 92;
  const queenX = 48;
  const queenY = height / 2;

  const nodes = useMemo(() => {
    const n = shownWorkers.length;
    if (n === 0) return [];
    const cols = n <= 4 ? n : Math.ceil(n / 2);
    const leftPad = 124;
    const rightPad = 24;
    const spanX = width - leftPad - rightPad;
    return shownWorkers.map((w, idx) => {
      const row = n <= 4 ? 0 : idx < cols ? 0 : 1;
      const col = n <= 4 ? idx : row === 0 ? idx : idx - cols;
      const rowCount = n <= 4 ? n : row === 0 ? cols : n - cols;
      const x =
        rowCount === 1
          ? leftPad + spanX * 0.45
          : leftPad + (spanX * col) / Math.max(1, rowCount - 1);
      const y = n <= 4 ? height / 2 : row === 0 ? 30 : height - 30;
      return { worker: w, x, y };
    });
  }, [height, shownWorkers]);

  return (
    <div className="swarm-graph-wrap" data-testid="swarm-hive-graph">
      <svg
        className="swarm-graph-svg"
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label={`Antigravity 蜂巢拓扑：${overview.workingCount} 作业 / ${overview.totalCount} 工蜂`}
      >
        {nodes.map(({ worker, x, y }) => {
          const midX = (queenX + x) * 0.5;
          const isHot = hoveredKey === worker.key || activeSubKey === worker.key;
          const isWorking = worker.status === "working";
          return (
            <path
              key={`edge-${worker.key}`}
              d={`M ${queenX + 16} ${queenY} C ${midX} ${queenY}, ${midX} ${y}, ${x - 14} ${y}`}
              className={`swarm-graph-edge status-${worker.status}${isHot ? " is-hot" : ""}${isWorking ? " is-flow" : ""}`}
            />
          );
        })}

        <g className={`swarm-graph-queen${overview.workingCount > 0 ? " is-live" : ""}`}>
          <polygon points={hexPoints(queenX, queenY, 16)} className="swarm-hex-core" />
          <text x={queenX} y={queenY + 3} textAnchor="middle" className="swarm-hex-txt is-queen">
            蜂王
          </text>
        </g>

        {nodes.map(({ worker, x, y }) => {
          const isHot = hoveredKey === worker.key || activeSubKey === worker.key;
          const shortName = worker.rosterName.length > 9 ? `${worker.rosterName.slice(0, 8)}…` : worker.rosterName;
          return (
            <g
              key={worker.key}
              className={`swarm-graph-worker status-${worker.status}${isHot ? " is-hot" : ""}`}
              tabIndex={0}
              role="button"
              aria-label={`工蜂 ${worker.rosterName}（${worker.roleLabel} · ${WORKER_STATUS_LABEL[worker.status] ?? worker.status}）`}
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
              <polygon points={hexPoints(x, y, isHot ? 14 : 12.5)} className="swarm-worker-hex" />
              <circle cx={x} cy={y} r={2.8} className={`swarm-worker-pulse status-${worker.status}`} />
              <text x={x} y={y + 21} textAnchor="middle" className="swarm-hex-name">
                {shortName}
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
});

export interface SwarmHiveMapStripProps {
  overview: SwarmHiveOverview;
  items: readonly SubSession[];
  activeSubKey?: string;
  onSelectWorker: (sub: SubSession) => void;
  onOpenWorkerAside?: (sub: SubSession) => void;
  onMentionWorker?: (rosterName: string) => void;
}

/**
 * Calm, Linear-grade Antigravity Swarm Roster List.
 * Renders directly inside the Subagent inspector tab as a clean grouped hierarchy
 * (`作业中` / `待命`) with subtle status dots, monospace `@rosterName`, quiet muted role labels,
 * hairline dividers, and an optional collapsed-by-default topology view. Zero pill soup.
 */
export const SwarmHiveMapStrip = memo(function SwarmHiveMapStrip({
  overview,
  items,
  activeSubKey,
  onSelectWorker,
  onOpenWorkerAside,
  onMentionWorker,
}: SwarmHiveMapStripProps) {
  const [hoveredKey, setHoveredKey] = useState<string | null>(null);
  const [showGraph, setShowGraph] = useState(false);

  if (!overview.isSwarmHive || items.length === 0) return null;

  const subByKey = new Map(items.map((s) => [s.key, s]));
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
          title={`进入工蜂 @${w.rosterName} 对话`}
          onClick={() => onSelectWorker(sub)}
        >
          <span className={`swarm-hive-dot status-${w.status}`} aria-hidden="true" />
          <div className="swarm-roster-body">
            <div className="swarm-roster-line1">
              <span className="swarm-roster-name mono truncate">@{w.rosterName}</span>
              <span className="swarm-roster-role">{w.roleLabel}</span>
              {metaStr ? <span className="swarm-roster-meta mono num">{metaStr}</span> : null}
            </div>
            {w.headline && w.headline !== w.rosterName ? (
              <div className="swarm-roster-headline truncate">{w.headline}</div>
            ) : null}
          </div>
        </button>

        <div className="swarm-roster-actions">
          {onOpenWorkerAside ? (
            <button
              type="button"
              className="swarm-act-btn"
              title={`右侧分屏打开 @${w.rosterName}`}
              aria-label={`分屏打开 ${w.rosterName}`}
              onClick={() => onOpenWorkerAside(sub)}
            >
              <Columns2 size={11} />
            </button>
          ) : null}
          {onMentionWorker ? (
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
          <SwarmHexIcon size={13} />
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
          title={showGraph ? "收起拓扑图" : "查看蜂巢星形拓扑"}
          onClick={() => setShowGraph((v) => !v)}
        >
          <GitBranch size={11} />
          <span>拓扑</span>
        </button>
      </div>

      {showGraph ? (
        <HoneycombTopologySvg
          overview={overview}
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
 * coordinator row inside the main Sidebar Agent list ("整页列表里的特殊展示方式").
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
  // Surface working workers first, then remaining workers, capped cleanly for sidebar ergonomics.
  const ordered = [
    ...overview.workers.filter((w) => w.status === "working"),
    ...overview.workers.filter((w) => w.status !== "working"),
  ];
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
            return (
              <div key={w.key} className="v3-swarm-tree-item" data-testid="sidebar-swarm-worker">
                <button
                  type="button"
                  className={`v3-swarm-tree-btn status-${w.status}`}
                  title={`@${w.rosterName}（${w.roleLabel}）${w.headline ? ` · ${w.headline}` : ""}\n点击打开 · Option+点击分屏`}
                  onClick={(e) => {
                    e.stopPropagation();
                    onSelectWorker(sub, e.altKey);
                  }}
                >
                  <span className={`swarm-hive-dot status-${w.status}`} aria-hidden="true" />
                  <span className="v3-swarm-tree-name mono truncate">
                    {overview.isSwarmHive ? `@${w.rosterName}` : w.rosterName}
                  </span>
                  <span className="v3-swarm-tree-role">{w.roleLabel}</span>
                </button>
                <button
                  type="button"
                  className="v3-swarm-tree-split"
                  title={`右侧分屏打开 @${w.rosterName}`}
                  aria-label={`分屏打开 ${w.rosterName}`}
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
