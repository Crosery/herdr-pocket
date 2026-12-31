import { ArrowUpRight, Folder, Laptop, Play, ShieldAlert } from "lucide-react";
import {
  formatCrashActivityBadge,
  formatCrashWakeOutcomeBadge,
  type AggregatedCrashRecoveryEntry,
  type AggregatedCrashRecoverySummary,
} from "../lib/autoResume";
import { shortRecoveryPathLabel, shortRecoveryTimeAgo } from "../lib/recoveryFilter";
import { PocketBadge, PocketButton } from "./PocketUI";

interface CrashRecoverySummaryStripProps {
  summary: AggregatedCrashRecoverySummary;
  multiHost: boolean;
  busyKey: string | null;
  onJumpToLive: (agentKey: string) => void;
  onManualWake: (entry: AggregatedCrashRecoveryEntry) => void;
}

/**
 * Surfaces the hostd post-reboot crash-recovery ledger inside SessionRecoveryModal:
 * shows every pre-crash active/suspended agent, whether it was auto-resumed, restored idle,
 * or failed, and offers 1-click jump or manual re-wake.
 */
export function CrashRecoverySummaryStrip({
  summary,
  multiHost,
  busyKey,
  onJumpToLive,
  onManualWake,
}: CrashRecoverySummaryStripProps) {
  if (summary.totalPreCrash === 0 && !summary.pendingRecovery) return null;

  return (
    <section className="srec-crash-strip" data-testid="srec-crash-recovery-strip">
      <div className="srec-crash-head">
        <div className="srec-crash-title">
          <ShieldAlert size={13} />
          <span>上次重启/崩溃前会话台账</span>
          <span className="mono srec-crash-total">{summary.totalPreCrash}</span>
        </div>
        <div className="srec-crash-counts">
          {summary.autoResumedCount > 0 ? (
            <PocketBadge tone="pink" className="srec-reason-badge">
              已自动续跑 {summary.autoResumedCount}
            </PocketBadge>
          ) : null}
          {summary.restoredIdleCount > 0 ? (
            <PocketBadge tone="lav" className="srec-reason-badge">
              恢复待命 {summary.restoredIdleCount}
            </PocketBadge>
          ) : null}
          {summary.failedCount > 0 ? (
            <PocketBadge tone="pink" className="srec-reason-badge">
              失败 {summary.failedCount}
            </PocketBadge>
          ) : null}
          {summary.pendingCount > 0 ? (
            <PocketBadge tone="neutral" className="srec-reason-badge">
              待补唤 {summary.pendingCount}
            </PocketBadge>
          ) : null}
        </div>
      </div>

      {summary.entries.length > 0 ? (
        <div className="srec-crash-list">
          {summary.entries.map((entry) => {
            const preBadge = formatCrashActivityBadge(entry.preCrashState);
            const outBadge = formatCrashWakeOutcomeBadge(entry.outcome, entry.continued);
            const displayName = entry.label || entry.title || entry.where || shortRecoveryPathLabel(entry.cwd) || entry.harness;
            const actionBusyKey = `crash:${entry.hostId}:${entry.id}`;
            const isLiveJump = Boolean(entry.agentKey && (entry.outcome === "auto_resumed" || entry.outcome === "restored_idle"));

            return (
              <div key={`${entry.hostId}:${entry.id}`} className="srec-crash-item">
                <div className="srec-crash-item-main">
                  <div className="srec-row-head">
                    <PocketBadge tone="neutral" className="srec-harness-badge mono">
                      {entry.harness}
                    </PocketBadge>
                    <PocketBadge tone={preBadge.tone} className="srec-reason-badge">
                      {preBadge.label}
                    </PocketBadge>
                    <PocketBadge tone={outBadge.tone} className="srec-reason-badge">
                      {outBadge.label}
                    </PocketBadge>
                    {multiHost ? (
                      <span className="srec-meta-chip" title={entry.hostName}>
                        <Laptop size={11} />
                        <span className="truncate">{entry.hostName}</span>
                      </span>
                    ) : null}
                    <span className="srec-time mono">{shortRecoveryTimeAgo(entry.lastSeenAt)}</span>
                  </div>
                  <div className="srec-crash-item-title truncate" title={displayName}>
                    {displayName}
                  </div>
                  {entry.lastTaskSummary && entry.lastTaskSummary !== displayName ? (
                    <div className="srec-crash-summary truncate" title={entry.lastTaskSummary}>
                      {entry.lastTaskSummary}
                    </div>
                  ) : null}
                  {entry.cwd ? (
                    <div className="srec-row-sub">
                      <span className="srec-cwd mono" title={entry.cwd}>
                        <Folder size={11} />
                        <span className="truncate">{shortRecoveryPathLabel(entry.cwd)}</span>
                      </span>
                      {entry.outcome === "failed" && entry.reason ? (
                        <span className="srec-crash-reason truncate" title={entry.reason}>
                          {entry.reason}
                        </span>
                      ) : null}
                    </div>
                  ) : null}
                </div>
                <div className="srec-row-actions">
                  {isLiveJump && entry.agentKey ? (
                    <PocketButton
                      size="sm"
                      variant="soft"
                      disabled={busyKey !== null}
                      onClick={() => onJumpToLive(entry.agentKey!)}
                    >
                      <ArrowUpRight size={12} />
                      <span>直达</span>
                    </PocketButton>
                  ) : entry.canResume ? (
                    <PocketButton
                      size="sm"
                      variant="primary"
                      disabled={busyKey !== null}
                      onClick={() => onManualWake(entry)}
                    >
                      <Play size={12} />
                      <span>{busyKey === actionBusyKey ? "补唤中…" : "一键补唤"}</span>
                    </PocketButton>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>
      ) : (
        <div className="srec-crash-summary">已冻结重启前运行快照，等待终端初始化后自动唤醒…</div>
      )}
    </section>
  );
}
