/**
 * H5 / HarmonyOS host connection diagnostics modal drawer.
 * Displays active vs standby routes, 3-hop health checks, and 1-tap reconnect / direct retry / copy diagnosis.
 */
import { memo, useCallback, useMemo, useState } from "react";
import { CheckCircle2, Copy, MinusCircle, RefreshCw, Wifi, XCircle } from "lucide-react";
import type { Device } from "@herdr-pocket/protocol";
import { PocketBadge, PocketButton, PocketModal, useToast } from "../components/PocketUI";
import { copyToClipboard } from "../lib/bridge";
import { ensureDirectLinkNow, measureHostRtt, pingRelay } from "../lib/relay";
import { liveStore } from "../lib/store";
import {
  buildWebHostConnectionDiagnosis,
  formatWebHostDiagnosticSummary,
  type WebDiagnosticHopState,
} from "./mobileHostConnectionModel";

export const MobileHostConnectionDrawer = memo(function MobileHostConnectionDrawer({
  open,
  host,
  onOpenChange,
}: {
  open: boolean;
  host: Device | null;
  onOpenChange: (next: boolean) => void;
}) {
  const toast = useToast();
  const link = liveStore.use((s) => s.link);
  const rttMs = liveStore.use((s) => s.rttMs);
  const direct = liveStore.use((s) => (host ? s.direct[host.id] : undefined));
  const directMeta = liveStore.use((s) => (host ? s.directMeta[host.id] : undefined));
  const hostProbeRtt = liveStore.use((s) => (host ? s.hostProbeRttMs[host.id] : undefined));
  const [probing, setProbing] = useState(false);

  const diag = useMemo(() => {
    if (!host) return null;
    return buildWebHostConnectionDiagnosis({
      device: host,
      relayLink: link,
      relayRttMs: rttMs,
      directKind: direct ? directMeta?.linkKind || "lan" : "relay",
      meshProvider: directMeta?.meshProvider ?? null,
      directRttMs: directMeta?.rttMs ?? hostProbeRtt ?? null,
      directError: directMeta?.lastError ?? null,
    });
  }, [direct, directMeta, host, hostProbeRtt, link, rttMs]);

  const handleReconnectAndPing = useCallback(async () => {
    if (!host || probing) return;
    setProbing(true);
    try {
      pingRelay();
      const ms = await measureHostRtt(host.id).catch(() => null);
      toast(typeof ms === "number" ? `测速完成：${Math.round(ms)} ms` : "已触发中继重连与测速");
    } finally {
      setProbing(false);
    }
  }, [host, probing, toast]);

  const handleRetryDirect = useCallback(() => {
    if (!host) return;
    ensureDirectLinkNow(host.id, true);
    toast(`已向 ${host.name} 发起直连探测`);
  }, [host, toast]);

  const handleCopyDiag = useCallback(() => {
    if (!diag) return;
    void copyToClipboard(formatWebHostDiagnosticSummary(diag))
      .then(() => toast("已复制脱敏连接诊断信息"))
      .catch(() => toast("复制失败", true));
  }, [diag, toast]);

  if (!host || !diag) return null;

  const renderHopIcon = (status: WebDiagnosticHopState) => {
    if (status === "ok") return <CheckCircle2 size={16} style={{ color: "var(--mint-text)", flexShrink: 0 }} />;
    if (status === "fail") return <XCircle size={16} style={{ color: "var(--danger, #e11d48)", flexShrink: 0 }} />;
    return <MinusCircle size={16} style={{ color: "var(--faint)", flexShrink: 0 }} />;
  };

  return (
    <PocketModal
      open={open}
      onOpenChange={onOpenChange}
      title={`${host.name} · 连接诊断`}
      subtitle={`当前路径：${diag.activeRouteLabel}${diag.rttLabel ? ` · ${diag.rttLabel}` : ""}`}
      width={400}
    >
      <div className="stack" style={{ gap: 12 }} data-testid="mobile-web-host-connection-drawer">
        <div className="stack" style={{ gap: 6 }}>
          <div className="faint" style={{ fontSize: 12, fontWeight: 700 }}>可用链路</div>
          <div className="mp-exp-group">
            {diag.routes.map((r) => (
              <div key={r.id} className="mp-exp-row" style={{ cursor: "default" }}>
                <div className="grow" style={{ minWidth: 0 }}>
                  <div style={{ fontWeight: 700, fontSize: 13.5 }}>{r.label}</div>
                  <div className="faint truncate" style={{ fontSize: 11.5 }}>{r.detail}</div>
                </div>
                <PocketBadge tone={r.state === "active" ? "mint" : "neutral"}>{r.badgeLabel}</PocketBadge>
              </div>
            ))}
          </div>
        </div>

        <div className="stack" style={{ gap: 6 }}>
          <div className="faint" style={{ fontSize: 12, fontWeight: 700 }}>三跳健康检查</div>
          <div className="stack" style={{ gap: 8, padding: 12, borderRadius: 12, background: "var(--surface-2)", border: "1px solid var(--divider)" }}>
            {diag.hops.map((hop) => (
              <div key={hop.id} className="row" style={{ gap: 8, alignItems: "flex-start" }} data-testid={`mobile-web-diag-hop-${hop.id}`}>
                {renderHopIcon(hop.status)}
                <div className="grow" style={{ minWidth: 0 }}>
                  <div style={{ fontWeight: 700, fontSize: 13 }}>{hop.title}</div>
                  <div className="faint" style={{ fontSize: 12 }}>{hop.detail}</div>
                </div>
              </div>
            ))}
            <div style={{ paddingTop: 8, borderTop: "1px solid var(--divider)", fontSize: 12 }}>
              <div>{diag.directHint}</div>
              <div className="faint" style={{ marginTop: 2 }}>{diag.suggestion}</div>
            </div>
          </div>
        </div>

        <div className="row" style={{ gap: 8 }}>
          <PocketButton size="sm" variant="soft" disabled={probing} onClick={() => void handleReconnectAndPing()}>
            <RefreshCw size={13} />{probing ? "测速中…" : "立即测速"}
          </PocketButton>
          <PocketButton size="sm" variant="primary" onClick={handleRetryDirect}>
            <Wifi size={13} />尝试直连
          </PocketButton>
          <PocketButton size="sm" variant="ghost" onClick={handleCopyDiag}>
            <Copy size={13} />复制诊断
          </PocketButton>
        </div>
      </div>
    </PocketModal>
  );
});
