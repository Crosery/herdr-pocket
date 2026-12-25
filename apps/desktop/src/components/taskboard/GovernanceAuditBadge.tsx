import { memo, useState, type CSSProperties } from "react";
import { AlertTriangle, ChevronDown, ChevronUp, GitCommitHorizontal, RefreshCw, ShieldAlert, ShieldCheck, ShieldOff } from "lucide-react";
import {
  GOVERNANCE_LIMITS,
  type GovernanceItemSummary,
  type GovernanceVerdictFreshness,
  type VerdictStatus,
} from "@herdr-pocket/protocol";
import { PocketBadge } from "../PocketUI";

export type GovernanceBadgeOverallState = "PASS" | "STALE" | "FAILED" | "CIRCUIT_BROKEN" | "PENDING";

export interface GovernanceAuditBadgeProps {
  itemId: string;
  summary?: GovernanceItemSummary | null;
  busy?: boolean;
  onRefresh?: () => void;
}

const SHORT_HASH_LEN = GOVERNANCE_LIMITS.SHORT_HASH_DISPLAY_CHARS;
const PREMISE_THRESHOLD = GOVERNANCE_LIMITS.PREMISE_ATTACK_THRESHOLD;

const VERDICT_LABEL: Record<VerdictStatus, string> = { PASS: "已通过", FAIL: "未通过", INCONCLUSIVE: "结论待定" };
const FRESHNESS_LABEL: Record<GovernanceVerdictFreshness, string> = { FRESH: "当前版本", STALE: "已失效", MISSING: "未签发" };

export function deriveGovernanceOverallState(summary: GovernanceItemSummary): GovernanceBadgeOverallState {
  if (summary.circuitBroken) return "CIRCUIT_BROKEN";
  if (summary.qaFreshness === "STALE" || summary.strictLeaderFreshness === "STALE") return "STALE";
  if (summary.qaStatus === "FAIL" || summary.strictLeaderStatus === "FAIL") return "FAILED";
  if (summary.mergeAllowed) return "PASS";
  return "PENDING";
}

function chipTone(status: VerdictStatus | null, freshness: GovernanceVerdictFreshness): "sky" | "warn" | "blush" | "neutral" {
  if (freshness === "STALE" || status === "INCONCLUSIVE") return "warn";
  if (status === "PASS" && freshness === "FRESH") return "sky";
  if (status === "FAIL") return "blush";
  return "neutral";
}

function formatShortHash(hash?: string): string {
  if (!hash) return "--";
  return hash.length > SHORT_HASH_LEN ? hash.slice(0, SHORT_HASH_LEN) : hash;
}

/** Translates any residual technical blocking string into plain Chinese copy (zero English jargon). */
export function humanizeBlockingReason(raw: string): string {
  const clean = raw.trim();
  if (!clean) return "尚未完成全部合入校验";
  if (/circuit_?broken|max_review_rounds/i.test(clean)) return "已达三轮评审上限，已触发熔断保护，需人工拍板";
  if (/zero_landing_theater/i.test(clean)) return "连续两轮零落地，已触发熔断保护，需人工解除";
  if (/STALE|fingerprint/i.test(clean)) return "代码已变更，原有验票已失效，需重新核验";
  if (/INCONCLUSIVE/i.test(clean)) return "验票结论待定，尚不能放行合入";
  if (/exit_code|verification/i.test(clean)) return "缺少最后一次改码后的真实校验通过记录";
  if (/tail edit/i.test(clean)) return "最后一次改码后尚未重跑验证";
  return clean;
}

const CARD_STYLE: CSSProperties = {
  display: "flex", flexDirection: "column", gap: 10, padding: "12px 14px",
  borderRadius: 12, border: "1px solid var(--divider)", background: "var(--surface-2)", minWidth: 0,
};
const ROW_STYLE: CSSProperties = {
  display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap", minWidth: 0,
};
const ALERT_BASE: CSSProperties = {
  display: "flex", alignItems: "flex-start", gap: 6, padding: "8px 10px",
  borderRadius: 9, fontSize: "calc(11.5px * var(--ts, 1))", lineHeight: 1.45, overflowWrap: "anywhere",
};
const DETAILS_STYLE: CSSProperties = {
  display: "flex", flexDirection: "column", gap: 6, padding: "9px 10px", borderRadius: 9,
  border: "1px solid var(--divider)", background: "var(--surface)",
  fontSize: "calc(11px * var(--ts, 1))", color: "var(--muted)", minWidth: 0, overflowWrap: "anywhere",
};

export const GovernanceAuditBadge = memo(function GovernanceAuditBadge({
  itemId,
  summary,
  busy = false,
  onRefresh,
}: GovernanceAuditBadgeProps) {
  const [expanded, setExpanded] = useState(false);
  if (!summary) return null;

  const overall = deriveGovernanceOverallState(summary);
  const overallMeta =
    overall === "PASS"
      ? { label: "双票放行", tone: "sky" as const, icon: <ShieldCheck size={14} style={{ color: "var(--sky-text)" }} /> }
      : overall === "STALE"
        ? { label: "代码已变更 · 需重审", tone: "warn" as const, icon: <ShieldAlert size={14} style={{ color: "var(--warn-text)" }} /> }
        : overall === "FAILED"
          ? { label: "验票未通过", tone: "blush" as const, icon: <ShieldOff size={14} style={{ color: "var(--blush-text)" }} /> }
          : overall === "CIRCUIT_BROKEN"
            ? { label: "已触发熔断", tone: "blush" as const, icon: <ShieldOff size={14} style={{ color: "var(--blush-text)" }} /> }
            : { label: "待双票核验", tone: "neutral" as const, icon: <ShieldAlert size={14} style={{ color: "var(--muted)" }} /> };

  const qaText = summary.qaStatus ? VERDICT_LABEL[summary.qaStatus] : "待签发";
  const leaderText = summary.strictLeaderStatus ? VERDICT_LABEL[summary.strictLeaderStatus] : "待签发";
  const auditWarns = [
    summary.unverifiedTailEdit ? "最后一次改码后尚未重跑验证" : null,
    summary.violationCount > 0 ? `存在 ${summary.violationCount} 项代码审计违规` : null,
    summary.unreportedCommandFailures > 0 ? `存在 ${summary.unreportedCommandFailures} 项未收敛命令失败` : null,
  ].filter(Boolean);
  const readableReasons = summary.blockingReasons.map(humanizeBlockingReason);

  return (
    <section
      style={CARD_STYLE}
      data-testid="governance-audit-badge"
      data-item-id={itemId}
      data-governance-state={overall}
      aria-label="合入验票状态"
    >
      <div style={ROW_STYLE}>
        <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: "calc(12.2px * var(--ts, 1))", color: "var(--ink)", minWidth: 0 }}>
          {overallMeta.icon}
          <strong>合入验票状态</strong>
          <span data-testid="governance-overall-badge">
            <PocketBadge tone={overallMeta.tone}>{overallMeta.label}</PocketBadge>
          </span>
        </span>
        <div style={{ display: "inline-flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
          {onRefresh ? (
            <button type="button" className="tb-mini-tool-btn" data-testid="governance-refresh-btn" disabled={busy} onClick={onRefresh}>
              <RefreshCw size={11} />
              <span>{busy ? "刷新中…" : "刷新验票"}</span>
            </button>
          ) : null}
          <button
            type="button"
            className="tb-mini-tool-btn"
            data-testid="governance-details-toggle"
            aria-expanded={expanded}
            onClick={() => setExpanded((v) => !v)}
          >
            {expanded ? <ChevronUp size={11.5} /> : <ChevronDown size={11.5} />}
            <span>{expanded ? "收起详情" : "展开详情"}</span>
          </button>
        </div>
      </div>

      <div style={{ display: "flex", flexWrap: "wrap", gap: 6, minWidth: 0 }} data-testid="governance-branch-chips">
        <span data-testid="governance-qa-chip">
          <PocketBadge tone={chipTone(summary.qaStatus, summary.qaFreshness)}>
            质检验收：{qaText} · {FRESHNESS_LABEL[summary.qaFreshness]}
          </PocketBadge>
        </span>
        <span data-testid="governance-leader-chip">
          <PocketBadge tone={chipTone(summary.strictLeaderStatus, summary.strictLeaderFreshness)}>
            监督复核：{leaderText} · {FRESHNESS_LABEL[summary.strictLeaderFreshness]}
          </PocketBadge>
        </span>
        <span data-testid="governance-round-chip">
          <PocketBadge tone={summary.circuitBroken ? "blush" : summary.triggerPremiseAttack ? "warn" : "neutral"}>
            评审轮次 {summary.roundNumber}/{summary.maxReviewRounds}
          </PocketBadge>
        </span>
      </div>

      {summary.circuitBroken ? (
        <div style={{ ...ALERT_BASE, background: "var(--blush-soft)", color: "var(--blush-text)" }} data-testid="governance-circuit-alert" role="alert">
          <ShieldOff size={13.5} style={{ flexShrink: 0, marginTop: 1 }} />
          <span>
            {summary.circuitBreakReason === "zero_landing_theater"
              ? "连续两轮零落地，已触发熔断保护，请人工拍板后继续。"
              : `已达 ${summary.maxReviewRounds} 轮评审上限，已触发熔断保护，等待人工升级决策。`}
          </span>
        </div>
      ) : summary.triggerPremiseAttack ? (
        <div style={{ ...ALERT_BASE, background: "var(--warn-soft)", color: "var(--warn-text)" }} data-testid="governance-premise-alert">
          <AlertTriangle size={13.5} style={{ flexShrink: 0, marginTop: 1 }} />
          <span>同一问题连续 {PREMISE_THRESHOLD} 轮未收敛，建议先换向核查前提假设再继续修改。</span>
        </div>
      ) : null}

      {auditWarns.length > 0 ? (
        <div style={{ ...ALERT_BASE, background: "var(--warn-soft)", color: "var(--warn-text)" }} data-testid="governance-audit-warn">
          <AlertTriangle size={13.5} style={{ flexShrink: 0, marginTop: 1 }} />
          <span>{auditWarns.join(" · ")}</span>
        </div>
      ) : null}

      {expanded ? (
        <div style={DETAILS_STYLE} data-testid="governance-details-panel">
          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            <GitCommitHorizontal size={12} />
            <span className="mono" data-testid="governance-patch-fingerprint">提交快照 {formatShortHash(summary.committedPatchId)}</span>
            <span aria-hidden="true">·</span>
            <span className="mono" data-testid="governance-dirty-fingerprint">工作区指纹 {formatShortHash(summary.dirtyTreeHash)}</span>
          </div>
          {readableReasons.length > 0 ? (
            <div data-testid="governance-blocking-reasons">当前阻断原因：{readableReasons.join("；")}</div>
          ) : (
            <div data-testid="governance-ready-note">四项合入门禁已全部通过，可执行快进合入。</div>
          )}
        </div>
      ) : null}
    </section>
  );
});
