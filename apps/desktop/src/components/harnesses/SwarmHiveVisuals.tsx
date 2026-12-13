import { memo } from "react";
import type { SubSession, SwarmHiveOverview } from "@herdr-pocket/protocol";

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

export interface SwarmHiveMapStripProps {
  overview: SwarmHiveOverview;
  items: readonly SubSession[];
  activeSubKey?: string;
  onSelectWorker: (sub: SubSession) => void;
}

/**
 * Interactive Coordinator-to-Workers hex topology strip displayed at the top of the
 * Antigravity Swarm Hive popover so users can scan active vs waiting workers at a glance.
 */
export const SwarmHiveMapStrip = memo(function SwarmHiveMapStrip({
  overview,
  items,
  activeSubKey,
  onSelectWorker,
}: SwarmHiveMapStripProps) {
  if (!overview.isSwarmHive || items.length === 0) return null;

  const subByKey = new Map(items.map((s) => [s.key, s]));

  return (
    <div className="swarm-hive-map" data-testid="swarm-hive-map" role="group" aria-label="工蜂群拓扑">
      <span className="swarm-hive-node is-queen">
        <SwarmHexIcon size={11} />
        <span>{overview.coordinatorLabel}</span>
      </span>
      {overview.workers.map((w) => {
        const sub = subByKey.get(w.key);
        if (!sub) return null;
        const isCurrent = w.key === activeSubKey;
        return (
          <button
            key={w.key}
            type="button"
            className={`swarm-hive-node is-worker status-${w.status}${isCurrent ? " is-current" : ""}`}
            data-testid="swarm-hive-worker-node"
            title={`${w.rosterName}（${w.roleLabel}）· ${w.headline}`}
            onClick={() => onSelectWorker(sub)}
          >
            <span className={`swarm-hive-dot status-${w.status}`} aria-hidden="true" />
            <span className="swarm-hive-name truncate">{w.rosterName}</span>
            <span className={`swarm-hive-role tone-${w.roleTone}`}>{w.roleLabel}</span>
          </button>
        );
      })}
    </div>
  );
});

export interface ChatSwarmHiveBarProps {
  overview: SwarmHiveOverview;
  items: readonly SubSession[];
  onSelectWorker: (sub: SubSession) => void;
  onOpenWorkerAside?: (sub: SubSession) => void;
  onOpenInspector?: () => void;
}

/**
 * Ultra-compact single-line pinned Swarm Hive live strip mounted directly above the chat stream
 * for active Antigravity `/swarm` sessions so workers and their status are immediately visible
 * without hunting for a hidden header dropdown.
 */
export const ChatSwarmHiveBar = memo(function ChatSwarmHiveBar({
  overview,
  items,
  onSelectWorker,
  onOpenWorkerAside,
  onOpenInspector,
}: ChatSwarmHiveBarProps) {
  if (!overview.isSwarmHive || overview.totalCount <= 0) return null;

  const subByKey = new Map(items.map((s) => [s.key, s]));
  const countText =
    overview.workingCount > 0
      ? `${overview.workingCount}/${overview.totalCount}`
      : String(overview.totalCount);

  return (
    <div
      className={`chat-swarm-hive-bar${overview.workingCount > 0 ? " is-live" : ""}`}
      data-testid="chat-swarm-hive-bar"
      role="region"
      aria-label="Antigravity 工蜂群"
    >
      <button
        type="button"
        className="chat-swarm-hive-anchor"
        title="点击打开工蜂群完整拓扑"
        onClick={() => onOpenInspector?.()}
      >
        <SwarmHexIcon size={12.5} />
        <span className="chat-swarm-hive-label">蜂群</span>
        <span className="chat-swarm-hive-count mono num">{countText}</span>
      </button>

      <div className="chat-swarm-hive-rail" role="list" aria-label="工蜂成员">
        {overview.workers.length > 0 ? (
          overview.workers.map((w) => {
            const sub = subByKey.get(w.key);
            if (!sub) return null;
            return (
              <button
                key={w.key}
                type="button"
                role="listitem"
                className={`chat-swarm-hive-chip status-${w.status}`}
                data-testid="chat-swarm-hive-worker"
                title={`${w.rosterName}（${w.roleLabel}）· ${w.headline}\n点击查看，右键分屏打开`}
                onClick={() => onSelectWorker(sub)}
                onContextMenu={(e) => {
                  if (!onOpenWorkerAside) return;
                  e.preventDefault();
                  onOpenWorkerAside(sub);
                }}
              >
                <span className={`swarm-hive-dot status-${w.status}`} aria-hidden="true" />
                <span className="chat-swarm-hive-chip-name truncate">{w.rosterName}</span>
                <span className={`swarm-hive-role tone-${w.roleTone}`}>{w.roleLabel}</span>
              </button>
            );
          })
        ) : (
          <span className="chat-swarm-hive-hint">点击左侧「蜂群」展开 {overview.totalCount} 只工蜂</span>
        )}
      </div>
    </div>
  );
});
