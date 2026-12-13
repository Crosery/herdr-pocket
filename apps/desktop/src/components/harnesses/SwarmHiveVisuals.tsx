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
