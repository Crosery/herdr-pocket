import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { ArrowRightLeft, CheckCircle2, Cloud, Laptop, RefreshCw, Server, ShieldCheck, Trash2, Wifi } from "lucide-react";
import {
  fetchServerProfileHosts,
  queuePendingOfflineHost,
  removePendingOfflineHost,
  removeServerProfile,
  runOneClickServerMigration,
  serverProfilesStore,
  snapshotCurrentServerProfile,
  switchToServerProfile,
  type HostMigrationStatus,
  type PendingOfflineHostMigration,
  type SavedServerHostSnapshot,
} from "../lib/serverProfiles";
import { isMockServer } from "../lib/mock";
import { getActiveToken, normalizeServer } from "../lib/relay";
import { liveStore, settingsStore } from "../lib/store";
import { classifyServerMode } from "../shell/ShellSidebar";
import { PocketBadge, PocketButton, PocketCheckbox, PocketIconButton, PocketSelect, useToast } from "./PocketUI";

const HOST_STATUS_LABEL: Record<HostMigrationStatus, { text: string; tone: "mint" | "sky" | "lav" | "warn" | "pink" | "neutral" }> = {
  idle: { text: "待迁入", tone: "neutral" },
  pairing: { text: "签发配对码", tone: "sky" },
  migrating: { text: "无感迁入中", tone: "lav" },
  done: { text: "已无感迁入", tone: "mint" },
  queued_offline: { text: "待上线补迁", tone: "warn" },
  rolled_back: { text: "已自动回滚", tone: "warn" },
  failed: { text: "迁入失败", tone: "pink" },
};

function ServerModeIcon({ mode }: { mode: string }) {
  if (mode === "official" || mode === "cloudflare") return <Cloud size={14} aria-hidden />;
  if (mode === "lan") return <Wifi size={14} aria-hidden />;
  return <Server size={14} aria-hidden />;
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
  const [includeSecrets, setIncludeSecrets] = useState(false);
  const [switchingServer, setSwitchingServer] = useState<string | null>(null);
  const [migrating, setMigrating] = useState(false);
  const [retryingOfflineId, setRetryingOfflineId] = useState<string | null>(null);
  const [hostStatus, setHostStatus] = useState<Record<string, { status: HostMigrationStatus; detail?: string }>>({});
  const [resultSummary, setResultSummary] = useState("");

  const activeSource = useMemo(
    () => otherProfiles.find((p) => p.server === sourceServer) ?? otherProfiles[0] ?? null,
    [otherProfiles, sourceServer],
  );
  const activeSourceServer = activeSource?.server ?? "";
  const activeSourceToken = activeSource?.token ?? "";

  useEffect(() => {
    if (!activeSourceServer) { setSourceServer(""); setHosts([]); return; }
    if (sourceServer !== activeSourceServer) setSourceServer(activeSourceServer);
    const initial = serverProfilesStore.get().profiles.find((p) => p.server === activeSourceServer)?.lastKnownHosts ?? [];
    setHosts(initial);
    const nextSel: Record<string, boolean> = {};
    for (const h of initial) nextSel[h.id] = true;
    setSelectedHostIds(nextSel);
  }, [activeSourceServer, sourceServer]);

  const refreshSourceHosts = useCallback(async (silent = false) => {
    if (!activeSourceServer || !activeSourceToken) return;
    setProbingSource(true);
    try {
      const fresh = await fetchServerProfileHosts(activeSourceServer, activeSourceToken);
      setHosts(fresh);
      setSelectedHostIds((prev) => {
        const next: Record<string, boolean> = {};
        for (const h of fresh) next[h.id] = prev[h.id] ?? true;
        return next;
      });
      if (!silent) toast(`已刷新来源服务器：检测到 ${fresh.length} 台电脑`);
    } catch {
      if (!silent) toast("来源服务器暂时不可达，已展示最近缓存电脑列表", true);
    } finally { setProbingSource(false); }
  }, [activeSourceServer, activeSourceToken, toast]);

  useEffect(() => {
    if (activeSourceServer && currentServer) void refreshSourceHosts(true);
  }, [activeSourceServer, currentServer, refreshSourceHosts]);

  const handleSwitchProfile = async (targetServer: string) => {
    if (switchingServer || migrating) return;
    setSwitchingServer(targetServer);
    try {
      const prof = await switchToServerProfile(targetServer);
      toast(`已切换到 ${prof.label}`);
    } catch (err) {
      toast(err instanceof Error ? err.message : "切换服务器失败", true);
    } finally { setSwitchingServer(null); }
  };

  const handleMigrateAll = async () => {
    const targetToken = getActiveToken();
    if (!activeSource || !currentServer || !targetToken || migrating) return;
    const pickedHosts = hosts.filter((h) => selectedHostIds[h.id] !== false);
    const includeWorkspace = includeMemories || includeTasks || includeCollabBots || includePreferences;
    if (pickedHosts.length === 0 && !includeWorkspace) { toast("请至少勾选一台电脑或一项工作区数据", true); return; }
    setMigrating(true);
    setResultSummary("");
    try {
      const res = await runOneClickServerMigration({
        sourceServer: activeSource.server, sourceToken: activeSource.token,
        targetServer: currentServer, targetToken, targetLabel: classifyServerMode(currentServer).label,
        hosts: pickedHosts, includeWorkspace,
        workspaceOptions: {
          memories: includeMemories, memos: includeMemories, tasks: includeTasks,
          collabBots: includeCollabBots, preferences: includePreferences, providers: includePreferences, includeSecrets,
        },
        onHostStatus: (hostId, status, detail) => setHostStatus((prev) => ({ ...prev, [hostId]: { status, detail } })),
      });
      const parts: string[] = [];
      if (res.migrated > 0) parts.push(`已无感迁入 ${res.migrated} 台在线电脑`);
      if (res.queuedOffline > 0) parts.push(`${res.queuedOffline} 台离线电脑已加入待迁入列表`);
      if (res.failed > 0) parts.push(`${res.failed} 台未迁入（已保护原连接）`);
      if (res.workspace) {
        const c = res.workspace.counts;
        parts.push(`数据合并：记忆 +${c.memories.added + c.memos.added}、任务 +${c.tasks.added}、协作助理 +${c.collabBots.added}`);
      } else if (res.workspaceError) parts.push(`工作区数据未导入：${res.workspaceError}`);
      const line = parts.join(" · ") || "迁入流程已完成";
      setResultSummary(line);
      toast(line, res.failed > 0 || Boolean(res.workspaceError));
    } finally { setMigrating(false); }
  };

  const handleRetryPendingOffline = async (item: PendingOfflineHostMigration) => {
    const targetToken = getActiveToken();
    const sourceProf = profiles.find((p) => p.server === item.sourceServer);
    if (!targetToken || !sourceProf || retryingOfflineId) return;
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
                      <PocketButton size="sm" variant="soft" disabled={Boolean(switchingServer) || migrating} data-testid="switch-server-profile-btn" data-profile-server={prof.server} onClick={() => void handleSwitchProfile(prof.server)}>
                        <span>{switching ? "切换中…" : "一键切换"}</span>
                      </PocketButton>
                      <PocketIconButton size="sm" tooltip="移除此档案" onClick={() => removeServerProfile(prof.server)}>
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
        <section className="sf-net-card sf-mig-card is-highlight" data-testid="server-migration-panel" aria-label="一键无感迁入当前服务器">
          <div className="sf-mig-head">
            <div className="sf-mig-head-title"><ShieldCheck size={15} aria-hidden /><span>一键无感迁入当前服务器</span></div>
            <div className="sf-mig-head-tools">
              {otherProfiles.length > 1 ? (
                <PocketSelect size="sm" ariaLabel="选择来源服务器" value={activeSource.server} onValueChange={setSourceServer} options={otherProfiles.map((p) => ({ value: p.server, label: `${p.label}（${p.account.label}）` }))} />
              ) : (
                <PocketBadge tone="neutral">来源：{activeSource.label}</PocketBadge>
              )}
              <PocketButton size="sm" variant="ghost" disabled={probingSource || migrating} data-testid="refresh-migration-source-btn" onClick={() => void refreshSourceHosts(false)}>
                <RefreshCw size={13} className={probingSource ? "pk-spin" : undefined} /><span>刷新</span>
              </PocketButton>
            </div>
          </div>
          <div className="sf-mig-desc">自动在当前服务器签发一次性配对码并原地切换在线电脑，运行中任务零中断、失败自动回滚；离线电脑自动记入待迁入列表。</div>
          {hosts.length > 0 ? (
            <div className="sf-mig-list" data-testid="migration-host-list">
              {hosts.map((h) => {
                const st = hostStatus[h.id];
                const badge = st ? HOST_STATUS_LABEL[st.status] : null;
                return (
                  <div key={h.id} className="sf-mig-host-row" data-testid="migration-host-row" data-host-id={h.id}>
                    <PocketCheckbox checked={selectedHostIds[h.id] !== false} onCheckedChange={(v) => setSelectedHostIds((prev) => ({ ...prev, [h.id]: v }))} disabled={migrating} ariaLabel={`选择迁入 ${h.name}`} />
                    <Laptop size={14} aria-hidden />
                    <div className="sf-mig-row-main">
                      <div className="sf-mig-row-title">
                        <span className="truncate">{h.name}</span>
                        <PocketBadge tone={h.online ? "mint" : "neutral"}>{h.online ? "在线" : "离线 · 自动队列"}</PocketBadge>
                        {badge ? <span data-testid={`migration-host-status-${h.id}`}><PocketBadge tone={badge.tone}>{badge.text}</PocketBadge></span> : null}
                      </div>
                      {st?.detail ? <div className="sf-mig-row-meta">{st.detail}</div> : null}
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="sf-mig-desc">来源服务器暂未检测到电脑，仍可一键合并记忆、任务与协作助理。</div>
          )}
          <div className="sf-mig-options" data-testid="migration-data-options">
            <label className="sf-mig-check-item"><PocketCheckbox checked={includeMemories} onCheckedChange={setIncludeMemories} disabled={migrating} ariaLabel="迁入记忆与备忘录" /><span>记忆与备忘录</span></label>
            <label className="sf-mig-check-item"><PocketCheckbox checked={includeTasks} onCheckedChange={setIncludeTasks} disabled={migrating} ariaLabel="迁入日历任务" /><span>日历任务</span></label>
            <label className="sf-mig-check-item"><PocketCheckbox checked={includeCollabBots} onCheckedChange={setIncludeCollabBots} disabled={migrating} ariaLabel="迁入协作助理" /><span>协作助理</span></label>
            <label className="sf-mig-check-item"><PocketCheckbox checked={includePreferences} onCheckedChange={setIncludePreferences} disabled={migrating} ariaLabel="迁入助理偏好" /><span>助理偏好</span></label>
            <label className="sf-mig-check-item"><PocketCheckbox checked={includeSecrets} onCheckedChange={setIncludeSecrets} disabled={migrating} ariaLabel="同时迁入模型服务商密钥" /><span>模型服务商密钥（敏感 · 可选）</span></label>
          </div>
          <div className="sf-mig-footer">
            <PocketButton size="sm" variant="primary" disabled={migrating || !currentOnline} data-testid="run-one-click-migration-btn" onClick={() => void handleMigrateAll()}>
              <CheckCircle2 size={14} /><span>{migrating ? "正在无感迁入…" : "一键无感迁入当前服务器"}</span>
            </PocketButton>
            {resultSummary ? <span className="sf-mig-summary" role="status" data-testid="migration-result-summary">{resultSummary}</span> : null}
          </div>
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
                  <PocketButton size="sm" variant="soft" disabled={retryingOfflineId === item.id || !currentOnline} data-testid="retry-offline-migration-btn" onClick={() => void handleRetryPendingOffline(item)}>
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
