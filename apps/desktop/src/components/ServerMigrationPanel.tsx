import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowRightLeft, CheckCircle2, Cloud, Copy, Laptop, RefreshCw, Server, ShieldCheck, Trash2, Wifi } from "lucide-react";
import { classifyHostMigrationSupport, MIN_HOST_MIGRATION_VERSION, type HostMigrationSupport } from "@herdr-pocket/protocol";
import * as serverProfilesMod from "../lib/serverProfiles";
import type {
  HostMigrationStatus,
  PendingOfflineHostMigration,
  SavedServerHostSnapshot,
} from "../lib/serverProfiles";
import { copyToClipboard } from "../lib/bridge";
import { isMockServer } from "../lib/mock";
import * as relayMod from "../lib/relay";
import { liveStore, settingsStore } from "../lib/store";
import { classifyServerMode } from "../shell/ShellSidebar";
import { PocketBadge, PocketButton, PocketCheckbox, PocketIconButton, PocketSelect, useToast } from "./PocketUI";
import { OfficialServerLoginCard } from "./OfficialServerLoginCard";

const {
  fetchServerProfileHosts,
  officialMigrationEndpoint,
  queuePendingOfflineHost,
  removePendingOfflineHost,
  removeServerProfile,
  runOneClickServerMigration,
  serverProfilesStore,
  snapshotCurrentServerProfile,
  switchToServerProfile,
} = serverProfilesMod;
const { getActiveToken, normalizeServer } = relayMod;

function UpgradeDownloadIcon() {
  return (
    <svg width={13} height={13} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
      <polyline points="7 10 12 15 17 10" />
      <line x1={12} y1={15} x2={12} y2={3} />
    </svg>
  );
}

const HOST_STATUS_LABEL: Record<HostMigrationStatus, { text: string; tone: "mint" | "sky" | "lav" | "warn" | "danger" | "neutral" }> = {
  idle: { text: "待迁入", tone: "neutral" },
  pairing: { text: "签发配对码", tone: "sky" },
  migrating: { text: "无感迁入中", tone: "lav" },
  upgrading: { text: "升级电脑端中", tone: "sky" },
  upgrade_required: { text: "需升级 hostd", tone: "warn" },
  done: { text: "已无感迁入", tone: "mint" },
  queued_offline: { text: "待上线补迁", tone: "warn" },
  rolled_back: { text: "已自动回滚", tone: "warn" },
  failed: { text: "迁入失败", tone: "danger" },
};

function ServerModeIcon({ mode }: { mode: string }) {
  if (mode === "official" || mode === "cloudflare") return <Cloud size={14} aria-hidden />;
  if (mode === "lan") return <Wifi size={14} aria-hidden />;
  return <Server size={14} aria-hidden />;
}

/** Both settings surfaces use a separate confirmation after account authorization.
 * Keep first-run enrollment independent and reset selections on any server switch. */
export function ServerSettingsAccess({ server, accountShareSlot }: { server: string | null; accountShareSlot?: ReactNode }) {
  return (
    <>
      <OfficialServerLoginCard server={server} autoConnectOnSignIn={false} />
      <ServerMigrationPanel key={server} accountShareSlot={accountShareSlot} />
    </>
  );
}

export function ServerMigrationPanel({ accountShareSlot }: { accountShareSlot?: ReactNode }) {
  const toast = useToast();
  const currentServerRaw = settingsStore.use((s) => s.server);
  const currentServer = currentServerRaw && !isMockServer(currentServerRaw) ? normalizeServer(currentServerRaw) : "";
  const link = liveStore.use((s) => s.link);
  const devices = liveStore.use((s) => s.devices);
  const profiles = serverProfilesStore.use((s) => s.profiles);
  const pendingOfflineAll = serverProfilesStore.use((s) => s.pendingOffline);
  const liveHostSig = useMemo(
    () => Object.values(devices).filter((d) => d.kind === "host").map((d) => `${d.id}:${d.online ? 1 : 0}:${d.name}`).sort().join("|"),
    [devices],
  );
  useEffect(() => {
    if (currentServer && link === "online") snapshotCurrentServerProfile();
  }, [currentServer, link, liveHostSig]);

  const otherProfiles = useMemo(() => profiles.filter((p) => p.server !== currentServer), [profiles, currentServer]);
  const pendingForCurrent = useMemo(
    () => (currentServer ? pendingOfflineAll.filter((q) => q.targetServer === currentServer) : []),
    [pendingOfflineAll, currentServer],
  );

  const [sourceServer, setSourceServer] = useState<string>(() => otherProfiles[0]?.server ?? "");
  const [hosts, setHosts] = useState<SavedServerHostSnapshot[]>([]);
  const [probingSource, setProbingSource] = useState(false);
  const [selectedHostIds, setSelectedHostIds] = useState<Record<string, boolean>>({});
  const [includeMemories, setIncludeMemories] = useState(true);
  const [includeTasks, setIncludeTasks] = useState(true);
  const [includeCollabBots, setIncludeCollabBots] = useState(true);
  const [includePreferences, setIncludePreferences] = useState(true);
  const [includeProviders, setIncludeProviders] = useState(true);
  const [includeSecrets, setIncludeSecrets] = useState(false);
  const [switchingServer, setSwitchingServer] = useState<string | null>(null);
  const [migrating, setMigrating] = useState(false);
  const [upgradingHostId, setUpgradingHostId] = useState<string | null>(null);
  const [copyingCmdHostId, setCopyingCmdHostId] = useState<string | null>(null);
  const [retryingOfflineId, setRetryingOfflineId] = useState<string | null>(null);
  const [hostStatus, setHostStatus] = useState<Record<string, { status: HostMigrationStatus; detail?: string }>>({});
  const [sourceRelayVersion, setSourceRelayVersion] = useState<string | undefined>(undefined);
  const [sourceWorkspaceSupport, setSourceWorkspaceSupport] = useState<HostMigrationSupport>("unknown");
  const [resultSummary, setResultSummary] = useState("");
  const [workspaceProblem, setWorkspaceProblem] = useState(false);

  const activeSource = useMemo(
    () => otherProfiles.find((p) => p.server === sourceServer) ?? otherProfiles[0] ?? null,
    [otherProfiles, sourceServer],
  );
  const activeSourceServer = activeSource?.server ?? "";
  const activeSourceToken = activeSource?.token ?? "";
  const targetOfficial = officialMigrationEndpoint(currentServer);
  const sourceOfficial = officialMigrationEndpoint(activeSourceServer);
  const providers = !targetOfficial && includeProviders;
  const allowSecrets = providers && !sourceOfficial;
  const probeGeneration = useRef(0);
  const busy = Boolean(switchingServer || migrating || retryingOfflineId || upgradingHostId);

  useEffect(() => {
    setIncludeSecrets(false);
    setHostStatus({});
    setSourceRelayVersion(undefined);
    setSourceWorkspaceSupport("unknown");
    setResultSummary("");
    setWorkspaceProblem(false);
    if (!activeSourceServer) { setSourceServer(""); setHosts([]); return; }
    if (sourceServer !== activeSourceServer) setSourceServer(activeSourceServer);
    const initial = serverProfilesStore.get().profiles.find((p) => p.server === activeSourceServer)?.lastKnownHosts ?? [];
    setHosts(initial);
    const nextSel: Record<string, boolean> = {};
    for (const h of initial) nextSel[h.id] = true;
    setSelectedHostIds(nextSel);
  }, [activeSourceServer, activeSourceToken, sourceServer]);

  const refreshSourceHosts = useCallback(async (silent = false) => {
    if (!activeSourceServer || !activeSourceToken) return;
    const generation = ++probeGeneration.current;
    setProbingSource(true);
    try {
      const probed = typeof serverProfilesMod.probeSourceMigrationCapabilities === "function"
        ? await serverProfilesMod.probeSourceMigrationCapabilities(activeSourceServer, activeSourceToken)
        : { hosts: await fetchServerProfileHosts(activeSourceServer, activeSourceToken), relayVersion: undefined, workspaceSupport: "unknown" as HostMigrationSupport };
      if (generation !== probeGeneration.current) return;
      const fresh = probed.hosts;
      setHosts(fresh);
      setSourceRelayVersion(probed.relayVersion);
      setSourceWorkspaceSupport(probed.workspaceSupport);
      setSelectedHostIds((prev) => {
        const next: Record<string, boolean> = {};
        for (const h of fresh) next[h.id] = prev[h.id] ?? true;
        return next;
      });
      if (!silent) toast(`已刷新来源服务器：检测到 ${fresh.length} 台电脑`);
    } catch {
      if (!silent && generation === probeGeneration.current) toast("来源服务器暂时不可达，已展示最近缓存电脑列表", true);
    } finally { if (generation === probeGeneration.current) setProbingSource(false); }
  }, [activeSourceServer, activeSourceToken, toast]);

  useEffect(() => {
    if (activeSourceServer && currentServer) void refreshSourceHosts(true);
    return () => { probeGeneration.current++; };
  }, [activeSourceServer, currentServer, refreshSourceHosts]);

  const handleSwitchProfile = async (targetServer: string) => {
    if (busy) return;
    setSwitchingServer(targetServer);
    try {
      const prof = await switchToServerProfile(targetServer);
      toast(`已切换到 ${prof.label}`);
    } catch (err) {
      toast(err instanceof Error ? err.message : "切换服务器失败", true);
    } finally { setSwitchingServer(null); }
  };

  const handleMigrateAll = async () => {
    const targetToken = getActiveToken(currentServer);
    if (!activeSource || !currentServer || !targetToken || busy || probingSource) return;
    if (normalizeServer(settingsStore.get().server ?? "") !== currentServer) return;
    const pickedHosts = hosts.filter((h) => selectedHostIds[h.id] !== false);
    const includeWorkspace = includeMemories || includeTasks || includeCollabBots || includePreferences || providers;
    if (pickedHosts.length === 0 && !includeWorkspace) { toast("请至少勾选一台电脑或一项工作区数据", true); return; }
    setMigrating(true);
    setResultSummary("");
    setWorkspaceProblem(false);
    try {
      const res = await runOneClickServerMigration({
        sourceServer: activeSource.server, sourceToken: activeSource.token,
        targetServer: currentServer, targetToken, targetLabel: classifyServerMode(currentServer).label,
        hosts: pickedHosts, includeWorkspace,
        workspaceOptions: {
          memories: includeMemories, memos: includeMemories, tasks: includeTasks,
          collabBots: includeCollabBots, preferences: includePreferences, providers, includeSecrets: allowSecrets && includeSecrets,
        },
        onHostStatus: (hostId, status, detail) => setHostStatus((prev) => ({ ...prev, [hostId]: { status, detail } })),
      });
      const parts: string[] = [];
      if (res.migrated > 0) parts.push(`已无感迁入 ${res.migrated} 台在线电脑`);
      if (res.queuedOffline > 0) parts.push(`${res.queuedOffline} 台离线电脑已加入待迁入列表`);
      if (res.upgradeRequired > 0) parts.push(`${res.upgradeRequired} 台电脑端 hostd 需先升级`);
      const otherFailed = Math.max(0, res.definiteFailed - res.upgradeRequired);
      if (otherFailed > 0) parts.push(`${otherFailed} 台迁入失败`);
      if (res.unverifiedTransport > 0) parts.push(`${res.unverifiedTransport} 台连接中断，请刷新核对`);
      if (res.workspace) {
        const c = res.workspace.counts;
        const groups = [c.memories, c.memos, c.tasks, c.collabBots, c.providers];
        const total = (key: "added" | "updated" | "skipped") => groups.reduce((sum, row) => sum + row[key], 0);
        parts.push(`数据新增 ${total("added")}、更新 ${total("updated")}、跳过 ${total("skipped")}`);
        if (includePreferences) parts.push(c.preferencesUpdated ? "已更新偏好" : "保留目标偏好");
        if (res.workspace.warnings.length) parts.push(res.workspace.warnings.join("；"));
      } else if (res.workspaceError) {
        setWorkspaceProblem(true);
        parts.push(`工作区未迁入，电脑连接未更改：${res.workspaceError}`);
      }
      const line = parts.join(" · ") || "迁入流程已完成";
      setResultSummary(line);
      if (res.migrated > 0) void refreshSourceHosts(true);
    } catch (error) {
      setResultSummary(typeof serverProfilesMod.formatMigrationErrorForUser === "function" ? serverProfilesMod.formatMigrationErrorForUser(error) : (error instanceof Error ? error.message : String(error)));
    } finally { setMigrating(false); setIncludeSecrets(false); }
  };

  const handleUpgradeAndMigrateHost = async (host: SavedServerHostSnapshot) => {
    const targetToken = getActiveToken(currentServer);
    if (!activeSource || !currentServer || !targetToken || busy) return;
    setUpgradingHostId(host.id);
    try {
      const outcome = await serverProfilesMod.upgradeLegacySourceHostAndMigrate({
        sourceServer: activeSource.server,
        sourceToken: activeSource.token,
        targetServer: currentServer,
        targetToken,
        targetLabel: classifyServerMode(currentServer).label,
        host,
        fetchHosts: fetchServerProfileHosts,
        migrateSingleHost: async (upgraded) =>
          runOneClickServerMigration({
            sourceServer: activeSource.server,
            sourceToken: activeSource.token,
            targetServer: currentServer,
            targetToken,
            targetLabel: classifyServerMode(currentServer).label,
            hosts: [upgraded],
            includeWorkspace: false,
            onHostStatus: (hostId, status, detail) => setHostStatus((prev) => ({ ...prev, [hostId]: { status, detail } })),
          }),
        onProgress: (phase, detail) => {
          const mapped: HostMigrationStatus =
            phase === "upgrading" || phase === "waiting_reconnect"
              ? "upgrading"
              : phase === "migrating"
                ? "migrating"
                : phase === "done"
                  ? "done"
                  : "failed";
          setHostStatus((prev) => ({ ...prev, [host.id]: { status: mapped, detail } }));
        },
      });
      if (outcome.ok) {
        toast(`${host.name} 已升级并无感迁入当前服务器`);
        setResultSummary(`${host.name} 已完成升级并无感迁入`);
        void refreshSourceHosts(true);
      } else {
        toast(outcome.error, true);
        setResultSummary(outcome.error);
      }
    } finally {
      setUpgradingHostId(null);
    }
  };

  const handleCopyManualReconnect = async (host: SavedServerHostSnapshot) => {
    const targetToken = getActiveToken(currentServer);
    if (!currentServer || !targetToken || copyingCmdHostId) return;
    setCopyingCmdHostId(host.id);
    try {
      const pair = await relayMod.createPairCode(currentServer, targetToken, "host");
      const cmd = serverProfilesMod.buildManualHostReconnectCommand(currentServer, pair);
      const copied = await copyToClipboard(cmd);
      toast(
        copied ? `已复制 ${host.name} 的手动重连命令（一次性配对码）` : `请在 ${host.name} 终端运行：${cmd}`,
        !copied,
      );
    } catch (err) {
      toast(typeof serverProfilesMod.formatMigrationErrorForUser === "function" ? serverProfilesMod.formatMigrationErrorForUser(err, host.version) : (err instanceof Error ? err.message : String(err)), true);
    } finally {
      setCopyingCmdHostId(null);
    }
  };

  const handleRetryPendingOffline = async (item: PendingOfflineHostMigration) => {
    const targetToken = getActiveToken(item.targetServer);
    const sourceProf = profiles.find((p) => p.server === item.sourceServer);
    if (!targetToken || !sourceProf || busy || normalizeServer(settingsStore.get().server ?? "") !== item.targetServer) return;
    setRetryingOfflineId(item.id);
    try {
      const fresh = await fetchServerProfileHosts(sourceProf.server, sourceProf.token);
      const match = fresh.find((h) => h.id === item.hostId);
      if (!match || !match.online) { toast(`${item.hostName} 仍处于离线状态，上线后再点补迁`, true); return; }
      const res = await runOneClickServerMigration({
        sourceServer: sourceProf.server, sourceToken: sourceProf.token, targetServer: item.targetServer,
        targetToken, hosts: [match], includeWorkspace: false,
        onHostStatus: (hostId, status, detail) => setHostStatus((prev) => ({ ...prev, [hostId]: { status, detail } })),
      });
      if (res.migrated > 0) { removePendingOfflineHost(item.id); toast(`${item.hostName} 已无感补迁到当前服务器`); }
      else {
        queuePendingOfflineHost({ sourceServer: item.sourceServer, targetServer: item.targetServer, hostId: item.hostId, hostName: item.hostName, platform: item.platform });
        toast(`${item.hostName} 补迁未完成，已保留在待迁入列表`, true);
      }
    } catch (err) { toast(err instanceof Error ? err.message : "补迁检查失败", true); }
    finally { setRetryingOfflineId(null); }
  };

  if (profiles.length === 0 && pendingForCurrent.length === 0 && !accountShareSlot) return null;
  const currentOnline = link === "online" && Boolean(currentServer && getActiveToken());

  return (
    <div className="sf-mig-stack" data-testid="server-migration-root">
      {profiles.length > 0 ? (
        <section className="sf-net-card sf-mig-card" data-testid="server-profiles-card" aria-label="服务器档案与一键切换">
          <div className="sf-mig-head">
            <div className="sf-mig-head-title"><ArrowRightLeft size={14} aria-hidden /><span>服务器档案与一键切换</span></div>
            <PocketBadge tone="neutral">{profiles.length} 个档案</PocketBadge>
          </div>
          <div className="sf-mig-desc">切换只更改本机连接。旧服可用且凭证有效时，可在这里切回；已迁入的电脑和数据不会随之还原。</div>
          <div className="sf-mig-list">
            {profiles.map((prof) => {
              const active = prof.server === currentServer;
              const info = classifyServerMode(prof.server);
              const switching = switchingServer === prof.server;
              return (
                <div key={prof.server} className={`sf-mig-profile-row${active ? " is-active" : ""}`} data-testid="server-profile-row" data-server-mode={info.mode} data-active={active ? "true" : "false"}>
                  <div className="sf-mig-row-main">
                    <div className="sf-mig-row-title">
                      <ServerModeIcon mode={info.mode} />
                      <span className="truncate">{prof.label}</span>
                      <PocketBadge tone={info.mode === "official" ? "pink" : "sky"}>{info.label}</PocketBadge>
                      {active ? <PocketBadge tone="mint">当前使用</PocketBadge> : null}
                    </div>
                    <div className="sf-mig-row-meta">
                      <span>{prof.account.label}</span>
                      <span>·</span>
                      <span className="mono truncate">{prof.server.replace(/^https?:\/\//i, "")}</span>
                      {prof.lastKnownHosts.length > 0 ? <span>· {prof.lastKnownHosts.length} 台电脑</span> : null}
                    </div>
                  </div>
                  {!active ? (
                    <div className="sf-mig-row-actions">
                      <PocketButton size="sm" variant="soft" disabled={busy} data-testid="switch-server-profile-btn" data-profile-server={prof.server} onClick={() => void handleSwitchProfile(prof.server)}>
                        <span>{switching ? "切换中…" : "一键切换"}</span>
                      </PocketButton>
                      <PocketIconButton size="sm" disabled={busy} tooltip="移除此档案" onClick={() => removeServerProfile(prof.server)}>
                        <Trash2 size={13} />
                      </PocketIconButton>
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        </section>
      ) : null}

      {currentServer && activeSource ? (
        <section className="sf-net-card sf-mig-card is-highlight" data-testid="server-migration-panel" aria-label="迁入电脑与工作区">
          <div className="sf-mig-head">
            <div className="sf-mig-head-title"><ShieldCheck size={15} aria-hidden /><span>迁入电脑与工作区</span></div>
            <div className="sf-mig-head-tools">
              {otherProfiles.length > 1 ? (
                <PocketSelect size="sm" disabled={busy} ariaLabel="选择来源服务器" value={activeSource.server} onValueChange={setSourceServer} options={otherProfiles.map((p) => ({ value: p.server, label: `${p.label}（${p.account.label}）` }))} />
              ) : (
                <PocketBadge tone="neutral">来源：{activeSource.label}</PocketBadge>
              )}
              <PocketButton size="sm" variant="ghost" disabled={probingSource || migrating} data-testid="refresh-migration-source-btn" onClick={() => void refreshSourceHosts(false)}>
                <RefreshCw size={13} className={probingSource ? "pk-spin" : undefined} /><span>刷新</span>
              </PocketButton>
            </div>
          </div>
          <div className="sf-mig-desc mono wrap-anywhere" data-testid="migration-direction">{activeSource.server} → {currentServer}</div>
          <div className="sf-mig-desc">复制所选数据，保留来源及目标较新的记录，不含会话记录或账号凭证。所选在线电脑会改连目标，离线电脑需上线后补迁。</div>
          {sourceWorkspaceSupport === "upgrade_required" ? (
            <div role="status" className="sf-mig-desc" data-testid="migration-legacy-relay-notice">
              来源服务器版本较旧{sourceRelayVersion ? `（${sourceRelayVersion}）` : ""}，暂不支持工作区数据导出；请升级来源服务器后再迁数据，或取消数据勾选直接迁入电脑。
            </div>
          ) : null}
          {hosts.length > 0 ? (
            <div className="sf-mig-list" data-testid="migration-host-list">
              {hosts.map((h) => {
                const st = hostStatus[h.id];
                const support = classifyHostMigrationSupport(h);
                const preflightUpgradeNeeded = h.online && support === "upgrade_required" && !st;
                const badge = st
                  ? HOST_STATUS_LABEL[st.status]
                  : preflightUpgradeNeeded
                    ? HOST_STATUS_LABEL.upgrade_required
                    : null;
                const showRecoveryActions =
                  h.online &&
                  (preflightUpgradeNeeded || st?.status === "upgrade_required" || st?.status === "failed");
                const detailText =
                  st?.detail ??
                  (preflightUpgradeNeeded
                    ? `当前电脑端版本为 ${h.version}，需升级至 ${MIN_HOST_MIGRATION_VERSION}+ 才能无感换服。`
                    : undefined);
                return (
                  <div key={h.id} className="sf-mig-host-row" data-testid="migration-host-row" data-host-id={h.id}>
                    <PocketCheckbox checked={selectedHostIds[h.id] !== false} onCheckedChange={(v) => setSelectedHostIds((prev) => ({ ...prev, [h.id]: v }))} disabled={migrating || Boolean(upgradingHostId)} ariaLabel={`选择迁入 ${h.name}`} />
                    <Laptop size={14} aria-hidden />
                    <div className="sf-mig-row-main">
                      <div className="sf-mig-row-title">
                        <span className="truncate">{h.name}</span>
                        <PocketBadge tone={h.online ? "mint" : "neutral"}>{h.online ? "在线" : "离线 · 自动队列"}</PocketBadge>
                        {badge ? <span data-testid={`migration-host-status-${h.id}`}><PocketBadge tone={badge.tone}>{badge.text}</PocketBadge></span> : null}
                      </div>
                      {detailText ? <div className="sf-mig-row-meta wrap-anywhere" data-testid={`migration-host-detail-${h.id}`}>{detailText}</div> : null}
                      {showRecoveryActions ? (
                        <div className="sf-mig-row-actions" style={{ marginTop: 6, flexWrap: "wrap", gap: 6 }}>
                          <PocketButton size="sm" variant="soft" disabled={busy || !currentOnline} data-testid={`upgrade-and-migrate-host-btn-${h.id}`} onClick={() => void handleUpgradeAndMigrateHost(h)}>
                            <UpgradeDownloadIcon />
                            <span>{upgradingHostId === h.id ? "正在升级并迁入…" : "一键升级并迁入"}</span>
                          </PocketButton>
                          <PocketButton size="sm" variant="ghost" disabled={Boolean(copyingCmdHostId) || !currentOnline} data-testid={`copy-manual-reconnect-btn-${h.id}`} onClick={() => void handleCopyManualReconnect(h)}>
                            <Copy size={13} aria-hidden />
                            <span>{copyingCmdHostId === h.id ? "签发中…" : "复制手动重连命令"}</span>
                          </PocketButton>
                        </div>
                      ) : null}
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="sf-mig-desc">{probingSource ? "正在查找来源电脑…" : "暂无来源电脑，仍可迁入所选数据。"}</div>
          )}
          <div className="sf-mig-options" data-testid="migration-data-options">
            <label className="sf-mig-check-item"><PocketCheckbox checked={includeMemories} onCheckedChange={setIncludeMemories} disabled={migrating} ariaLabel="迁入记忆与备忘录" /><span>记忆与备忘录</span></label>
            <label className="sf-mig-check-item"><PocketCheckbox checked={includeTasks} onCheckedChange={setIncludeTasks} disabled={migrating} ariaLabel="迁入日历任务" /><span>日历任务</span></label>
            <label className="sf-mig-check-item"><PocketCheckbox checked={includeCollabBots} onCheckedChange={setIncludeCollabBots} disabled={migrating} ariaLabel="迁入协作助理" /><span>协作助理</span></label>
            <label className="sf-mig-check-item"><PocketCheckbox checked={includePreferences} onCheckedChange={setIncludePreferences} disabled={migrating} ariaLabel="迁入助理偏好" /><span>助理偏好</span></label>
            {!targetOfficial ? <label className="sf-mig-check-item"><PocketCheckbox checked={providers} onCheckedChange={(v) => { setIncludeProviders(v); setIncludeSecrets(false); }} disabled={busy} ariaLabel="迁入模型服务商设置" /><span>模型服务商设置</span></label> : null}
            {allowSecrets ? <label className="sf-mig-check-item"><PocketCheckbox checked={includeSecrets} onCheckedChange={setIncludeSecrets} disabled={busy} ariaLabel="同时迁入模型服务商密钥" /><span>模型服务商密钥（敏感 · 可选）</span></label> : null}
          </div>
          {targetOfficial ? <div className="sf-mig-desc" data-testid="migration-provider-policy">官方节点不接收模型服务商设置和密钥，请在目标单独设置。</div> : null}
          {allowSecrets && includeSecrets ? <div role="alert" className="inline-alert">服务商密钥将一并复制到目标服务器。请确认你信任该服务器。</div> : null}
          <div className="sf-mig-footer">
            <PocketButton size="sm" variant="primary" disabled={busy || probingSource || !currentOnline} data-testid="run-one-click-migration-btn" onClick={() => void handleMigrateAll()}>
              <CheckCircle2 size={14} /><span>{migrating ? "正在迁入…" : "授权并迁入所选内容"}</span>
            </PocketButton>
            {resultSummary ? <span className="sf-mig-summary wrap-anywhere" role="status" data-testid="migration-result-summary">{resultSummary}</span> : null}
          </div>
          {workspaceProblem ? (
            <div className="sf-mig-footer">
              <PocketButton size="sm" variant="soft" disabled={busy} data-testid="migration-return-source" onClick={() => void handleSwitchProfile(activeSource.server)}>
                <ArrowRightLeft size={14} /><span>切回来源服务器</span>
              </PocketButton>
              {hosts.length ? (
                <PocketButton size="sm" variant="ghost" disabled={busy} data-testid="migration-select-hosts-only" onClick={() => {
                  setIncludeMemories(false); setIncludeTasks(false); setIncludeCollabBots(false);
                  setIncludePreferences(false); setIncludeProviders(false); setIncludeSecrets(false);
                  setResultSummary("已取消全部数据选项。请核对电脑列表，再授权迁入。");
                  setWorkspaceProblem(false);
                }}>改为仅迁电脑</PocketButton>
              ) : null}
            </div>
          ) : null}
        </section>
      ) : null}

      {pendingForCurrent.length > 0 ? (
        <section className="sf-net-card sf-mig-card" data-testid="pending-offline-migrations" aria-label="待迁入列表">
          <div className="sf-mig-head">
            <div className="sf-mig-head-title"><Laptop size={14} aria-hidden /><span>待迁入列表（上线后一键补迁）</span></div>
            <PocketBadge tone="warn">{pendingForCurrent.length} 台待补迁</PocketBadge>
          </div>
          <div className="sf-mig-list">
            {pendingForCurrent.map((item) => (
              <div key={item.id} className="sf-mig-profile-row" data-testid="pending-offline-row" data-host-id={item.hostId}>
                <div className="sf-mig-row-main">
                  <div className="sf-mig-row-title"><span className="truncate">{item.hostName}</span><PocketBadge tone="warn">等待上线</PocketBadge></div>
                  <div className="sf-mig-row-meta mono truncate">来源：{item.sourceServer.replace(/^https?:\/\//i, "")}</div>
                </div>
                <div className="sf-mig-row-actions">
                  <PocketButton size="sm" variant="soft" disabled={busy || !currentOnline} data-testid="retry-offline-migration-btn" onClick={() => void handleRetryPendingOffline(item)}>
                    <span>{retryingOfflineId === item.id ? "检查中…" : "上线补迁"}</span>
                  </PocketButton>
                  <PocketIconButton size="sm" tooltip="移除待迁入记录" onClick={() => removePendingOfflineHost(item.id)}><Trash2 size={13} /></PocketIconButton>
                </div>
              </div>
            ))}
          </div>
        </section>
      ) : null}

      {accountShareSlot ? <div data-slot="account-network-share">{accountShareSlot}</div> : null}
    </div>
  );
}

export function PendingMigrationNoticeBanner({ onOpenSettings }: { onOpenSettings: () => void }) {
  const currentServerRaw = settingsStore.use((s) => s.server);
  const currentServer = currentServerRaw && !isMockServer(currentServerRaw) ? normalizeServer(currentServerRaw) : "";
  const profiles = serverProfilesStore.use((s) => s.profiles);
  const pendingOffline = serverProfilesStore.use((s) => s.pendingOffline);
  if (!currentServer) return null;
  const pendingCount = pendingOffline.filter((q) => q.targetServer === currentServer).length;
  const otherHosts = profiles.filter((p) => p.server !== currentServer).reduce((acc, p) => acc + p.lastKnownHosts.length, 0);
  if (pendingCount === 0 && otherHosts === 0) return null;
  return (
    <div className="sf-mig-inline-banner" data-testid="devices-migration-banner">
      <div className="sf-mig-row-main">
        <div className="sf-mig-row-title">
          <ArrowRightLeft size={14} aria-hidden />
          <span>{pendingCount > 0 ? `有 ${pendingCount} 台离线电脑等待补迁到当前服务器` : `检测到其他服务器档案中有 ${otherHosts} 台电脑可一键无感迁入`}</span>
        </div>
      </div>
      <PocketButton size="sm" variant="soft" onClick={onOpenSettings}>前往服务器与迁移</PocketButton>
    </div>
  );
}
