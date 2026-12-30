/**
 * B2: Collapsible per-host Route & 3-Hop Connection Diagnosis drawer
 * mounted inside `DevicesView` cards.
 *
 * Displays:
 *   1. Available routes (`使用中` vs `待命` vs `未连通`)
 *   2. 3-hop health checks (`中继服务器 -> 目标电脑在线 -> 端到端直连`)
 *   3. 3-button recovery bar (`立即测速`, `重试直连`, `复制诊断信息`)
 */

import { memo, useCallback, useState } from "react";
import { Activity, Check, Copy, Minus, Wifi, X } from "lucide-react";
import { PocketBadge, PocketButton, useToast } from "./PocketUI";
import {
  formatSanitizedDiagnosisText,
  type DiagnosisHopStatus,
  type HostConnectionDiagnosis,
  type HostRouteUsageState,
} from "../lib/connectionDiagnosticsModel";
import { copyToClipboard } from "../lib/bridge";
import { ensureDirectLinkNow, measureHostRtt, measureRelayRtt } from "../lib/relay";
import { serverLabel } from "./Sidebar";
import { settingsStore } from "../lib/store";

const PROBE_TIMEOUT_MS = 4_000;

function routeBadgeMeta(state: HostRouteUsageState): { label: string; tone: "mint" | "lav" | "neutral" } {
  if (state === "in_use") return { label: "使用中", tone: "mint" };
  if (state === "standby") return { label: "待命", tone: "lav" };
  return { label: "未连通", tone: "neutral" };
}

function HopStatusIcon({ status }: { status: DiagnosisHopStatus }) {
  if (status === "ok") return <Check size={12} className="hrd-hop-ic is-ok" aria-hidden="true" />;
  if (status === "fail") return <X size={12} className="hrd-hop-ic is-fail" aria-hidden="true" />;
  return <Minus size={12} className="hrd-hop-ic is-pending" aria-hidden="true" />;
}

export interface HostRouteDiagnosisPanelProps {
  diagnosis: HostConnectionDiagnosis;
}

export const HostRouteDiagnosisPanel = memo(function HostRouteDiagnosisPanel({
  diagnosis,
}: HostRouteDiagnosisPanelProps) {
  const toast = useToast();
  const server = settingsStore.use((s) => s.server);
  const [probing, setProbing] = useState(false);
  const [retryingDirect, setRetryingDirect] = useState(false);

  const handleProbe = useCallback(async () => {
    setProbing(true);
    try {
      await Promise.all([
        measureRelayRtt(PROBE_TIMEOUT_MS),
        diagnosis.reachable ? measureHostRtt(diagnosis.hostId, PROBE_TIMEOUT_MS) : Promise.resolve(null),
      ]);
      toast("测速完成");
    } finally {
      setProbing(false);
    }
  }, [diagnosis.hostId, diagnosis.reachable, toast]);

  const handleRetryDirect = useCallback(() => {
    setRetryingDirect(true);
    ensureDirectLinkNow(diagnosis.hostId, true);
    void measureHostRtt(diagnosis.hostId, PROBE_TIMEOUT_MS).finally(() => {
      setRetryingDirect(false);
    });
    toast(`已向「${diagnosis.hostName}」发起直连重试`);
  }, [diagnosis.hostId, diagnosis.hostName, toast]);

  const handleCopyDiag = useCallback(async () => {
    const text = formatSanitizedDiagnosisText(diagnosis, serverLabel(server));
    const ok = await copyToClipboard(text);
    toast(ok ? "已复制脱敏连接诊断信息" : "复制失败", !ok);
  }, [diagnosis, server, toast]);

  return (
    <div
      className="hrd-panel"
      data-testid="host-route-diagnosis-panel"
      data-host-id={diagnosis.hostId}
    >
      <div className="hrd-section">
        <div className="hrd-section-title">可用链路</div>
        <div className="hrd-routes">
          {diagnosis.routes.map((route) => {
            const meta = routeBadgeMeta(route.state);
            return (
              <div key={route.kind} className="hrd-route-row" data-route-kind={route.kind} data-route-state={route.state}>
                <span className="hrd-route-label truncate">{route.label}</span>
                {route.detail ? <span className="hrd-route-detail mono">{route.detail}</span> : null}
                <PocketBadge tone={meta.tone}>{meta.label}</PocketBadge>
              </div>
            );
          })}
        </div>
      </div>

      <div className="hrd-section">
        <div className="hrd-section-title">3 跳健康检查</div>
        <div className="hrd-hops">
          {diagnosis.hops.map((hop) => (
            <div key={hop.id} className={`hrd-hop-row is-${hop.status}`} data-hop-id={hop.id} data-hop-status={hop.status}>
              <div className="hrd-hop-main">
                <HopStatusIcon status={hop.status} />
                <span className="hrd-hop-label">{hop.label}</span>
                <span className="hrd-hop-detail">{hop.detail}</span>
              </div>
              {hop.advice ? <div className="hrd-hop-advice">{hop.advice}</div> : null}
            </div>
          ))}
        </div>
      </div>

      <div className="hrd-actions">
        <PocketButton size="sm" variant="soft" data-testid="hrd-probe-btn" disabled={probing} onClick={() => void handleProbe()}>
          <Activity size={12} className={probing ? "spin" : ""} />
          <span>{probing ? "测速中…" : "立即测速"}</span>
        </PocketButton>
        <PocketButton size="sm" variant="ghost" data-testid="hrd-retry-direct-btn" disabled={retryingDirect || !diagnosis.reachable} onClick={handleRetryDirect}>
          <Wifi size={12} />
          <span>{retryingDirect ? "重试中…" : "重试直连"}</span>
        </PocketButton>
        <PocketButton size="sm" variant="ghost" data-testid="hrd-copy-diag-btn" onClick={() => void handleCopyDiag()}>
          <Copy size={12} />
          <span>复制诊断信息</span>
        </PocketButton>
      </div>
    </div>
  );
});
