import { useCallback, useEffect, useMemo, useState } from "react";
import { Activity, Check, ChevronDown, ChevronRight, ChevronUp, Copy, Cpu, Laptop, Monitor, Plus, Smartphone, Trash2 } from "lucide-react";
import type { Device, DeviceKind } from "@herdr-pocket/protocol";
import { EmptyState, PocketBadge, PocketButton, PocketCard, PocketIconButton, PocketModal, fs, useToast } from "../components/PocketUI";
import { HostMetricsDetailPanel, HostMetricsSummaryStrip, useHostMetricsPoller } from "../components/HostMetricsPanel";
import { HostRouteDiagnosisPanel } from "../components/HostRouteDiagnosisPanel";
import { PortalViewerModal } from "../components/PortalViewerModal";
import { assetUrl, copyToClipboard, isH5Web } from "../lib/bridge";
import { buildHostConnectionDiagnosis } from "../lib/connectionDiagnosticsModel";
import { resolveInkSceneArt } from "../lib/assistantAvatarStore";
import { partitionDevices, type ClassifiedDevice } from "../lib/deviceRole";
import { useLocalHostDeviceId } from "../lib/fonts";
import { buildDirectRemoteDesktopOpenParams } from "../lib/hostMetricsFormat";
import { installHostCommand } from "../components/LocalHostDeps";
import { classifyLatency, describeHostTransport } from "../lib/networkMeta";
import { openPortalSurface } from "../lib/portalClient";
import { getActiveToken, measureHostRtt, measureRelayRtt, revokeDevice } from "../lib/relay";
import { useInvitation } from "../components/PairPhoneModal";
import { PendingMigrationNoticeBanner } from "../components/ServerMigrationPanel";
import { openSettingsFrame } from "../shell/shellStore";
import { liveStore, relTime, settingsStore } from "../lib/store";

export function DevicesView({
  onShowHostAgents,
  addHostNonce = 0,
  onPairPhone,
}: {
  onShowHostAgents: (hostId: string) => void;
  /** Bumped by the sidebar's "添加电脑" to open the add dialog on the computer tab. */
  addHostNonce?: number;
  onPairPhone?: () => void;
}) {
  const toast = useToast();
  const devicesMap = liveStore.use((s) => s.devices);
  const agentsMap = liveStore.use((s) => s.agents);
  const directMap = liveStore.use((s) => s.direct);
  const directMeta = liveStore.use((s) => s.directMeta);
  const hostProbeRttMs = liveStore.use((s) => s.hostProbeRttMs);
  const relayRttMs = liveStore.use((s) => s.rttMs);
  const link = liveStore.use((s) => s.link);
  const relayOnline = link === "online";
  const myId = settingsStore.use((s) => s.deviceId);
  const localHostId = useLocalHostDeviceId();
  const [inviteOpen, setInviteOpen] = useState(false);
  const [probing, setProbing] = useState(false);
  const [expandedMetricsHostIds, setExpandedMetricsHostIds] = useState<Record<string, boolean>>({});
  const [expandedDiagHostIds, setExpandedDiagHostIds] = useState<Record<string, boolean>>({});
  const [launchingRemoteHostId, setLaunchingRemoteHostId] = useState<string | null>(null);
  const [remotePortal, setRemotePortal] = useState<{ hostId: string; portalId: string | null } | null>(null);
  useEffect(() => {
    if (addHostNonce) setInviteOpen(true);
  }, [addHostNonce]);
  const [confirmRemove, setConfirmRemove] = useState<Device | null>(null);

  const { desktop, mobile, desktopOnlineCount, mobileOnlineCount } = useMemo(
    () => partitionDevices(devicesMap, { myId, localHostId, relayOnline, directMap }),
    [devicesMap, directMap, localHostId, myId, relayOnline],
  );
  const hostDevices = useMemo(
    () => desktop.map((item) => item.device).filter((d) => d.kind === "host"),
    [desktop],
  );
  const { byHost: metricsByHost, refreshHost: refreshHostMetrics } = useHostMetricsPoller(hostDevices, {
    enabled: !remotePortal,
    relayOnline,
    directMap,
  });
  const totalCount = desktop.length + mobile.length;

  const toggleHostMetrics = useCallback(
    (hostId: string) => {
      setExpandedMetricsHostIds((prev) => {
        const nextOpen = !prev[hostId];
        if (nextOpen) refreshHostMetrics(hostId);
        return { ...prev, [hostId]: nextOpen };
      });
    },
    [refreshHostMetrics],
  );

  const handleOpenRemoteDesktop = useCallback(
    async (host: Device) => {
      if (launchingRemoteHostId === host.id) return;
      setLaunchingRemoteHostId(host.id);
      try {
        const res = await openPortalSurface(host.id, buildDirectRemoteDesktopOpenParams(host));
        setRemotePortal({ hostId: host.id, portalId: res.item.id });
      } catch (e) {
        toast((e as Error)?.message || "打开远程桌面失败", true);
      } finally {
        setLaunchingRemoteHostId((cur) => (cur === host.id ? null : cur));
      }
    },
    [launchingRemoteHostId, toast],
  );

  const probeAll = async () => {
    setProbing(true);
    try {
      const onlineHosts = Object.values(devicesMap).filter(
        (d) => d.kind === "host" && (Boolean(directMap[d.id]) || (relayOnline && d.online)),
      );
      await Promise.all([
        ...(relayOnline ? [measureRelayRtt(4_000)] : []),
        ...onlineHosts.map((h) => measureHostRtt(h.id, 4_000)),
      ]);
    } finally {
      setProbing(false);
    }
  };

  const renderCard = (item: ClassifiedDevice) => {
    const d = item.device;
    const isHost = d.kind === "host";
    const count = isHost ? agentsMap[d.id]?.filter((a) => !a.isShell).length ?? 0 : 0;
    const hasDirect = isHost && Boolean(directMap[d.id]);
    const hostReachable = isHost && (hasDirect || (relayOnline && d.online));
    const relayDisconnectedCard = !relayOnline && !hasDirect;
    const online = isHost ? hostReachable : relayOnline && (d.online || Boolean(item.mergedViewer?.online));
    const isDesktopViewer = !isHost && /控制端|desktop|桌面/i.test(item.roleLabel) && !/手机/.test(item.roleLabel);
    const Icon = isHost ? Laptop : isDesktopViewer ? Monitor : Smartphone;
    const roleTone = item.isLocalHost ? "mint" : item.isExecutionHost ? "lav" : "neutral";
    const transport = isHost ? describeHostTransport(directMap[d.id], directMeta[d.id]) : null;
    const shownRtt = isHost
      ? hasDirect
        ? (directMeta[d.id]?.rttMs ?? hostProbeRttMs[d.id] ?? null)
        : relayOnline
          ? (hostProbeRttMs[d.id] ?? relayRttMs ?? null)
          : null
      : null;
    const latInfo = classifyLatency(shownRtt);
    const metricsEntry = hostReachable || (relayDisconnectedCard && expandedMetricsHostIds[d.id]) ? metricsByHost[d.id] : undefined;
    const metricsExpanded = Boolean((hostReachable || relayDisconnectedCard) && expandedMetricsHostIds[d.id]);
    const diagExpanded = Boolean(isHost && expandedDiagHostIds[d.id]);
    const hostDiag = isHost
      ? buildHostConnectionDiagnosis({
          device: d,
          relayLink: link,
          relayRttMs,
          directAddr: directMap[d.id],
          directMeta: directMeta[d.id],
          hostProbeRttMs: hostProbeRttMs[d.id],
        })
      : null;
    const openingRemote = launchingRemoteHostId === d.id;
    return (
      <PocketCard key={d.id}>
        <div className="device-card">
          <div className="device-main">
            <div className={`device-icon${online ? " on" : ""}`}>
              <Icon size={20} />
            </div>
            <div className="device-text">
              <div className="device-name-row">
                <span className="device-name" title={d.name}>{d.name}</span>
                {item.isCurrentDevice ? <PocketBadge tone="pink">当前设备 · 本机</PocketBadge> : null}
                {item.isCurrentDevice && !isHost ? null : <PocketBadge tone={roleTone}>{item.roleLabel}</PocketBadge>}
                {isHost && online && transport ? (
                  <PocketBadge tone={latInfo.tone}>
                    <span className="mono">
                      {transport.shortLabel}{typeof shownRtt === "number" ? ` · ${shownRtt}ms` : ""}
                    </span>
                  </PocketBadge>
                ) : relayDisconnectedCard ? (
                  <PocketBadge tone="warn">连接已断开 · 状态未知</PocketBadge>
                ) : (
                  <PocketBadge tone={online ? "mint" : "neutral"} pulse={online}>
                    {online ? "在线" : "离线"}
                  </PocketBadge>
                )}
              </div>
              <div className="faint device-meta">
                <span>
                  {[
                    d.platform,
                    d.version ? `v${d.version}` : null,
                    isHost ? `${count} 个 Agent` : item.isCurrentDevice ? item.roleLabel : null,
                    `最后活动 ${relTime(d.lastSeenAt)}`,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </span>
                {hostDiag ? (
                  <button
                    type="button"
                    className="hrd-inline-toggle"
                    data-testid="device-route-diagnosis-toggle"
                    data-host-id={d.id}
                    aria-expanded={diagExpanded}
                    onClick={() => setExpandedDiagHostIds((prev) => ({ ...prev, [d.id]: !prev[d.id] }))}
                  >
                    <span>
                      {hostDiag.activeRouteLabel}
                      {typeof hostDiag.activeRttMs === "number" ? ` · ${hostDiag.activeRttMs}ms` : ""}
                      {" · 链路与诊断"}
                    </span>
                    {diagExpanded ? <ChevronDown size={12} aria-hidden="true" /> : <ChevronRight size={12} aria-hidden="true" />}
                  </button>
                ) : null}
              </div>
              {hostReachable ? <HostMetricsSummaryStrip entry={metricsEntry} /> : null}
            </div>
          </div>

          <div className="device-actions">
            {hostReachable ? (
              <>
                <PocketButton
                  size="sm"
                  variant={metricsExpanded ? "primary" : "ghost"}
                  aria-expanded={metricsExpanded}
                  onClick={() => toggleHostMetrics(d.id)}
                >
                  <Cpu size={14} />
                  <span>实时硬件状态</span>
                  {metricsExpanded ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                </PocketButton>
                <PocketButton
                  size="sm"
                  variant="soft"
                  disabled={openingRemote}
                  onClick={() => void handleOpenRemoteDesktop(d)}
                >
                  <Monitor size={14} />
                  <span>{openingRemote ? "连接中…" : "远程桌面"}</span>
                </PocketButton>
              </>
            ) : null}
            {isHost ? (
              <PocketButton size="sm" variant="soft" onClick={() => onShowHostAgents(d.id)}>
                看它的 Agents
              </PocketButton>
            ) : null}
            {!item.isCurrentDevice ? (
              <PocketIconButton size="sm" tooltip="移除授权" onClick={() => setConfirmRemove(d)}>
                <Trash2 size={15} />
              </PocketIconButton>
            ) : null}
          </div>
          {metricsExpanded ? (
            <HostMetricsDetailPanel
              entry={metricsEntry}
              disconnected={relayDisconnectedCard}
              onRefresh={() => refreshHostMetrics(d.id)}
            />
          ) : null}
          {diagExpanded && hostDiag ? <HostRouteDiagnosisPanel diagnosis={hostDiag} /> : null}
        </div>
      </PocketCard>
    );
  };

  const h5 = isH5Web();
  const headerSub = relayOnline
    ? `桌面运行载体 ${desktopOnlineCount}/${desktop.length} · 移动控制端 ${mobileOnlineCount}/${mobile.length}${typeof relayRttMs === "number" ? ` · 中继 ${relayRttMs} ms` : ""}`
    : desktopOnlineCount > 0
      ? `桌面运行载体 ${desktopOnlineCount}/${desktop.length} 直连在线 · 中继已断开`
      : `与服务器连接已断开，状态未知（共 ${totalCount} 台已配对设备）`;
  return (
    <div className="main-scroll">
      <div style={{ maxWidth: 960, margin: "0 auto" }} className="stack">
        <div className="between wrap" style={{ gap: 10, flexWrap: "wrap" }}>
          <div style={{ flex: "1 1 220px", minWidth: 0 }}>
            <h2 className="cute-font" style={{ margin: 0, fontSize: fs(26) }}>设备管理</h2>
            <div className="faint">{headerSub}</div>
          </div>
          <div className="row wrap" style={{ gap: 8 }}>
            <PocketButton variant="ghost" disabled={probing} onClick={() => void probeAll()}>
              <Activity size={15} className={probing ? "pk-spin" : undefined} />
              <span>{probing ? "测速中…" : "测速"}</span>
            </PocketButton>
            {onPairPhone ? (
              <PocketButton variant="soft" onClick={onPairPhone}>
                <Smartphone size={15} />
                <span>{h5 ? "生成配对码" : "扫码连接手机"}</span>
              </PocketButton>
            ) : null}
            <PocketButton onClick={() => setInviteOpen(true)}>
              <Plus size={15} />
              <span>添加电脑</span>
            </PocketButton>
          </div>
        </div>

        <PendingMigrationNoticeBanner onOpenSettings={() => openSettingsFrame("machines")} />

        {totalCount === 0 ? (
          <EmptyState
            mood="sleepy"
            title="还没有已配对设备"
            body={h5 ? "点“添加电脑”拿到安装命令，或点“生成配对码”。" : "点“添加电脑”拿到安装命令，或点“扫码连接手机”。"}
          />
        ) : (
          <div className="stack" style={{ gap: 18 }}>
            <div className="stack" style={{ gap: 10 }}>
              <div className="device-section-head">
                <span className="ink-scene-badge is-sm" aria-hidden="true">
                  <img
                    src={assetUrl(resolveInkSceneArt("telemetry").asset)}
                    alt=""
                    width={30}
                    height={30}
                    loading="lazy"
                    decoding="async"
                  />
                </span>
                <span className="device-section-title">桌面端 · 运行载体</span>
                <span className="faint device-section-sub">可直接运行终端/Agent 并本地直连，也可互相远程联调</span>
              </div>
              {desktop.length ? (
                desktop.map(renderCard)
              ) : (
                <div className="faint device-section-empty">还没有桌面端加入。</div>
              )}
            </div>

            <div className="stack" style={{ gap: 10 }}>
              <div className="device-section-head">
                <span className="ink-scene-badge is-sm" aria-hidden="true">
                  <img
                    src={assetUrl(resolveInkSceneArt("mobile").asset)}
                    alt=""
                    width={30}
                    height={30}
                    loading="lazy"
                    decoding="async"
                  />
                </span>
                <span className="device-section-title">移动端 · 便携控制</span>
                <span className="faint device-section-sub">随时随地查看消息、排队发送并控制任意在线桌面端</span>
              </div>
              {mobile.length ? (
                mobile.map(renderCard)
              ) : (
                <div className="faint device-section-empty">还没有手机端加入，点右上角“扫码连接手机”即可控制桌面端。</div>
              )}
            </div>
          </div>
        )}
      </div>

      <AddDeviceModal open={inviteOpen} onOpenChange={setInviteOpen} />

      <RemoveDeviceDialog device={confirmRemove} onClose={() => setConfirmRemove(null)} />

      {remotePortal ? (
        <PortalViewerModal
          open
          onOpenChange={(next) => {
            if (!next) setRemotePortal(null);
          }}
          hostId={remotePortal.hostId}
          activePortalId={remotePortal.portalId}
          onSelectPortalId={(pid) => setRemotePortal((prev) => (prev ? { ...prev, portalId: pid } : null))}
        />
      ) : null}
    </div>
  );
}

/** Asks before revoking a device's token on the relay; `device` null = closed. */
export function RemoveDeviceDialog({ device, onClose }: { device: Device | null; onClose: () => void }) {
  const toast = useToast();
  const server = settingsStore.use((s) => s.server);
  const revoke = async (d: Device) => {
    const token = getActiveToken();
    if (!server || !token) return;
    try {
      await revokeDevice(server, token, d.id);
      toast(`已移除 ${d.name}`);
    } catch (e) {
      toast((e as Error).message, true);
    }
  };
  return (
    <PocketModal open={Boolean(device)} onOpenChange={(v) => !v && onClose()} title="移除设备？" width={380}>
      {device ? (
        <div className="stack">
          <div className="muted">将吊销「{device.name}」的访问令牌，它需要重新配对才能连接。</div>
          <div className="row" style={{ justifyContent: "flex-end" }}>
            <PocketButton variant="ghost" onClick={onClose}>取消</PocketButton>
            <PocketButton
              variant="danger"
              onClick={async () => {
                onClose();
                await revoke(device);
              }}
            >
              确认移除
            </PocketButton>
          </div>
        </div>
      ) : null}
    </PocketModal>
  );
}

export function AddDeviceModal({ open, onOpenChange, hostOnly = false }: { open: boolean; hostOnly?: boolean; onOpenChange: (v: boolean) => void }) {
  const toast = useToast();
  const [kind, setKind] = useState<DeviceKind>("host");
  const { server, pair, qr: qrUrl, loading, error, issue, expired, remaining } = useInvitation(kind, open);
  const hostCmd = installHostCommand(server ?? undefined);

  if (hostOnly) {
    const command = pair && server && installHostCommand(server, pair.code);
    const available = command && !expired && pair && Number.isFinite(pair.expiresAt);
    return (
      <PocketModal open={open} onOpenChange={onOpenChange} title="接入电脑" dataTour="add-device-modal">
        <div className="stack">
          <p>在要接入的电脑上打开终端，粘贴安装命令并回车。已有连接的电脑请先确认是否要改用当前服务器。</p>
          <div className="muted" role="status">
            {loading ? "正在准备一次性配对码…" : error || (command ? "命令含一次性配对码，请勿转发。"+remaining : "当前连接无法生成安装命令。")}
          </div>
          <PocketButton variant="primary" disabled={!available} data-testid="setup-host-copy" onClick={async () => {
            if (!available || !command || !pair || pair.expiresAt <= Date.now()) return;
            const copied = await copyToClipboard(command).catch(() => false);
            toast(copied ? "已复制，请在目标电脑运行" : "无法复制，请检查剪贴板权限", !copied);
          }}>
            <Copy size={15} aria-hidden /> 复制安装命令
          </PocketButton>
          {!loading && <PocketButton variant="ghost" onClick={issue}>{available ? "换一个配对码" : "重新获取"}</PocketButton>}
        </div>
      </PocketModal>
    );
  }

  return (
    <PocketModal open={open} onOpenChange={onOpenChange} title="添加新设备" subtitle="选择新设备类型，使用二维码或命令行接入" width={480} dataTour="add-device-modal">
      <div className="stack">
        <div className="segmented" style={{ alignSelf: "flex-start" }}>
          <button className={kind === "host" ? "active" : ""} onClick={() => setKind("host")}>接入电脑 (Host)</button>
          <button className={kind === "viewer" ? "active" : ""} onClick={() => setKind("viewer")}>接入手机 / 桌面端</button>
        </div>

        <PocketCard soft>
          {loading ? (
            <div className="muted" style={{ padding: 20, textAlign: "center" }}>正在生成配对码…</div>
          ) : pair ? (
            <div className="row wrap" style={{ justifyContent: "center", gap: 16 }}>
              {qrUrl ? <img src={qrUrl} alt="配对二维码" style={{ width: 148, height: 148, borderRadius: 14, background: "#fff", padding: 6 }} /> : null}
              <div className="stack grow" style={{ minWidth: 200 }}>
                <div>
                  <div className="faint">配对码 · {remaining}</div>
                  <div className="mono" style={{ fontSize: fs(22), fontWeight: 800, color: "var(--accent-text)" }}>{pair.code}</div>
                </div>
                <div className="faint truncate">{pair.link}</div>
                <div className="row wrap">
                  <PocketButton
                    size="sm"
                    variant="soft"
                    disabled={expired}
                    onClick={async () => {
                      if (pair.expiresAt <= Date.now()) return;
                      await copyToClipboard(`${server} ${pair.code}`);
                      toast("已复制服务器与配对码");
                    }}
                  >
                    <Copy size={13} />
                    <span>复制配对文本</span>
                  </PocketButton>
                  <PocketButton size="sm" variant="ghost" onClick={issue}>
                    <Check size={13} />
                    <span>换一个码</span>
                  </PocketButton>
                </div>
              </div>
            </div>
          ) : null}
        </PocketCard>

        {kind === "host" && hostCmd ? (
          <div className="stack" style={{ gap: 6 }}>
            <div className="faint">在要接入的电脑上打开终端（Windows 用 PowerShell），运行：</div>
            <div className="mono" style={{ fontSize: fs(12), padding: 10, borderRadius: 12, background: "var(--surface-2)", border: "1px solid var(--divider)", wordBreak: "break-all" }}>
              {hostCmd}
            </div>
            <PocketButton
              size="sm"
              variant="ghost"
              style={{ alignSelf: "flex-start" }}
              onClick={async () => {
                await copyToClipboard(hostCmd);
                toast("已复制电脑端安装命令");
              }}
            >
              <Copy size={13} />
              <span>复制安装命令</span>
            </PocketButton>
          </div>
        ) : null}
      </div>
    </PocketModal>
  );
}
