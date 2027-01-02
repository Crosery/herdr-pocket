import { promptStatus } from "../lib/agentPromptEvidence";
import { Suspense, lazy, useEffect, useMemo, useRef, useState } from "react";
import { Activity, AlertTriangle, Bot, CheckCircle2, ChevronLeft, ChevronRight, Circle, Copy, FolderOpen, Gauge, Info, Keyboard, Laptop, ListChecks, Loader2, MessageSquareText, MoreHorizontal, Power, Radio, ScreenShare, Search, Square, Terminal, XCircle } from "lucide-react";
import {
  evaluateQuotaAlerts,
  filterEligibleQuotaAlerts,
  normalizeQuotaProviderKey,
  sanitizePlausibleModelId,
  sortQuotasForAgent,
  type Agent,
  type AgentListeningPort,
  type SubSession,
} from "@herdr-pocket/protocol";
import { VendorAvatar, XiaoyangOrb, statusTone } from "../components/MascotAndVendor";
import { ModelBrandIcon } from "../components/ModelBrandIcon";
import { EmptyState, PocketBadge, PocketButton, PocketIconButton, PocketModal, fs, useToast } from "../components/PocketUI";
import { ProcessDetailModalHost, requestOpenProcessDetail } from "../components/ProcessDetailModal";
import { parseSubagentDisplay } from "../components/SubagentNav";
import { copyToClipboard } from "../lib/bridge";
import { useAgentInlineQuota, useAgentUsageSnapshot } from "../lib/agentUsageStore";
import { quotaAlertPrefsStore } from "../lib/hostQuotasStore";
import {
  recordLocalAgentViewMode,
  recordLocalFocusPosition,
  resolveSyncedAgentPaneMode,
  syncedUiStateStore,
} from "../lib/uiStateSync";
import { dispatchPaneFind, extractSingleLineSelection } from "../lib/paneFind";
import { openPortalSurface } from "../lib/portalClient";
import { rpcCall } from "../lib/relay";
import { STATUS_LABEL, agentTitle, liveStore, relTime, settingsStore } from "../lib/store";
import { canUseChatUi } from "../shell/agentInfo";
import { AgentDetailPanel } from "../views/AgentsView";
import { MobileTermPad } from "./MobileTermPad";

const WorkbenchView = lazy(() => import("../views/WorkbenchView").then((m) => ({ default: m.WorkbenchView })));

type DetailSeg = "chat" | "term" | "files" | "subs" | "info";

function money(usd: number | undefined): string | null {
  if (typeof usd !== "number" || !Number.isFinite(usd) || usd <= 0) return null;
  return usd < 0.01 ? `<$0.01` : `$${usd.toFixed(2)}`;
}

interface H5RuntimeProcess {
  pid: number;
  ppid: number;
  name: string;
  command: string;
  elapsedSec?: number;
  cpuPct?: number;
  ports?: number[];
}

interface H5TodoItem {
  id: string;
  content: string;
  status: "pending" | "in_progress" | "completed" | "cancelled";
  activeForm?: string;
}

interface H5RuntimeInfo {
  processes: H5RuntimeProcess[];
  todoList?: {
    items: H5TodoItem[];
    source: string;
    harness: string;
    updatedAt: number;
    summary: { total: number; completed: number; inProgress: number; pending: number };
  };
}

const H5_RUNTIME_TIMEOUT_MS = 8_000;

export function MobileAgentDetail({
  agent,
  initialTab = "chat",
  onBack,
  onOpenWorkbench,
}: {
  agent: Agent;
  initialTab?: "chat" | "term";
  onBack: () => void;
  onOpenWorkbench?: (agentKey: string) => void;
}) {
  const toast = useToast();
  const device = liveStore.use((s) => s.devices[agent.deviceId]);
  const dark = settingsStore.use((s) => s.theme) === "dark";
  const online = device?.online ?? false;
  const status = promptStatus(agent);

  const chatAllowed = canUseChatUi(agent);
  const syncedMode = syncedUiStateStore.use((s) =>
    s.state.agentViewModes?.[agent.key] ?? s.state.defaultAgentViewMode,
  );
  const ackedQuotaAlerts = syncedUiStateStore.use((s) => s.state.acknowledgedQuotaAlerts);
  const [seg, setSeg] = useState<DetailSeg>(() =>
    resolveSyncedAgentPaneMode(agent.key, chatAllowed, initialTab, "chat"),
  );
  const [padOpen, setPadOpen] = useState(false);
  const [subs, setSubs] = useState<SubSession[]>([]);
  const [subsLoading, setSubsLoading] = useState(false);
  const [livePorts, setLivePorts] = useState<AgentListeningPort[] | null>(null);
  const [liveRuntime, setLiveRuntime] = useState<H5RuntimeInfo | null>(null);
  const [portsLoading, setPortsLoading] = useState(false);
  const [stoppingPort, setStoppingPort] = useState<number | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [killOpen, setKillOpen] = useState(false);

  const ports = livePorts ?? agent.listeningPorts ?? [];
  const runtimeInfo = liveRuntime ?? (agent as Agent & { runtime?: H5RuntimeInfo }).runtime ?? null;
  const processes = runtimeInfo?.processes ?? [];
  const todoList = runtimeInfo?.todoList;

  const chatAllowedRef = useRef(chatAllowed);
  chatAllowedRef.current = chatAllowed;
  useEffect(() => {
    setSeg(resolveSyncedAgentPaneMode(agent.key, chatAllowedRef.current, initialTab, "chat"));
    setLivePorts(null);
    setLiveRuntime(null);
    recordLocalFocusPosition({ workbenchMode: "work", selectedAgentKey: agent.key });
  }, [agent.key, initialTab]);

  useEffect(() => {
    if (!syncedMode) return;
    const desired = resolveSyncedAgentPaneMode(agent.key, chatAllowedRef.current, undefined, "chat");
    setSeg((prev) => (prev === "chat" || prev === "term" ? desired : prev));
  }, [agent.key, syncedMode]);

  useEffect(() => {
    if (seg !== "subs" || !online) return;
    let alive = true;
    void (rpcCall as (d: string, m: string, p: unknown, t: number) => Promise<H5RuntimeInfo>)(
      agent.deviceId,
      "agent.runtime",
      { agent: agent.key },
      H5_RUNTIME_TIMEOUT_MS,
    )
      .then((res) => {
        if (alive && res) setLiveRuntime(res);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [agent.deviceId, agent.key, agent.runtimeRevision, online, seg]);

  useEffect(() => {
    if (!chatAllowed && seg === "chat") {
      setSeg("term");
    }
  }, [chatAllowed, seg]);

  const refreshPorts = async () => {
    setPortsLoading(true);
    try {
      const res = await rpcCall(agent.deviceId, "agent.ports", { agent: agent.key, action: "list" }, 8_000);
      setLivePorts(res.ports);
    } catch (e) {
      toast((e as Error).message || "检测监听端口失败", true);
    } finally {
      setPortsLoading(false);
    }
  };

  const stopPort = async (p: AgentListeningPort) => {
    setStoppingPort(p.port);
    try {
      const res = await rpcCall(agent.deviceId, "agent.ports", { agent: agent.key, action: "stop", pid: p.pid, port: p.port }, 8_000);
      setLivePorts(res.ports);
      toast(`已停止 :${p.port} (${p.processName})`);
    } catch (e) {
      toast((e as Error).message || `停止 :${p.port} 失败`, true);
    } finally {
      setStoppingPort(null);
    }
  };

  useEffect(() => {
    if (seg !== "subs") return;
    let cancelled = false;
    setSubsLoading(true);
    void rpcCall(agent.deviceId, "session.children", { agent: agent.key })
      .then((res) => {
        if (!cancelled) setSubs(res.sessions ?? []);
      })
      .catch(() => {
        if (!cancelled) setSubs([]);
      })
      .finally(() => {
        if (!cancelled) setSubsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [agent.deviceId, agent.key, seg]);

  const title = agentTitle(agent);
  const costText = money(agent.costUsd);
  const usageReport = useAgentUsageSnapshot(!agent.isShell ? agent.key : undefined);
  const warnRemainingPct = quotaAlertPrefsStore.use((s) => s.warnRemainingPct);
  const inlineQuota = useAgentInlineQuota(
    !agent.isShell ? agent.key : undefined,
    agent.harness,
    agent.model,
  );
  const activeQuotaAlerts = useMemo(() => {
    if (agent.isShell || !usageReport?.quotas?.length) return [];
    const matchingProviders = new Set<string>();
    if (inlineQuota) {
      if (inlineQuota.providerKey) matchingProviders.add(inlineQuota.providerKey);
      for (const item of inlineQuota.items) {
        const key = normalizeQuotaProviderKey(item.provider);
        if (key) matchingProviders.add(key);
      }
    }
    const scopedBars =
      matchingProviders.size > 0
        ? usageReport.quotas.filter((q) => matchingProviders.has(normalizeQuotaProviderKey(q.provider)))
        : sortQuotasForAgent(usageReport.quotas, agent.harness, agent.model || usageReport.model);
    const rawAlerts = evaluateQuotaAlerts(scopedBars, { warnRemainingPct });
    return filterEligibleQuotaAlerts(rawAlerts, ackedQuotaAlerts);
  }, [ackedQuotaAlerts, agent.harness, agent.isShell, agent.model, inlineQuota, usageReport, warnRemainingPct]);
  const topQuotaAlert = activeQuotaAlerts[0] ?? null;

  const openUsageCardFromElement = (el: HTMLElement) => {
    const r = el.getBoundingClientRect();
    if (typeof window !== "undefined") {
      window.dispatchEvent(
        new CustomEvent("pocket:agent-action", {
          detail: {
            agentKey: agent.key,
            action: "openUsageCard",
            toggle: true,
            anchorEl: el,
            anchorRect: {
              left: r.left,
              top: r.top,
              right: r.right,
              bottom: r.bottom,
              width: r.width,
              height: r.height,
            },
          },
        }),
      );
    }
  };

  const runtimeCount = ports.length + processes.length + (todoList?.items.length ?? 0) + (subs.length || agent.subagents || 0);
  const primaryMode: "chat" | "term" = seg === "term" || !chatAllowed ? "term" : "chat";
  const inSubView = seg === "files" || seg === "subs" || seg === "info";

  return (
    <div className="mp-detail-root" style={{ position: "relative" }}>
      <div className="mp-detail-header">
        <div className="mp-detail-top">
          <PocketIconButton size="sm" tooltip={inSubView ? "返回会话" : "返回列表"} onClick={() => { if (inSubView) setSeg(chatAllowed ? "chat" : "term"); else onBack(); }}>
            <ChevronLeft size={19} />
          </PocketIconButton>
          <VendorAvatar harness={agent.harness} isShell={agent.isShell} dark={dark} size={28} />
          <div className="grow" style={{ minWidth: 0, overflow: "hidden" }}>
            <div className="truncate" style={{ fontWeight: 750, fontSize: fs(14.5) }}>{title}</div>
            <div className="row" style={{ gap: 5, fontSize: fs(11), color: "var(--mp-muted)", minWidth: 0, overflow: "hidden" }}>
              <span className="truncate">{device?.name ?? agent.deviceId}</span>
              <span>·</span>
              <span className="truncate">{!online ? "离线" : agent.errored ? "出错了" : STATUS_LABEL[status]}</span>
            </div>
          </div>
          {chatAllowed ? (
            <PocketButton
              size="sm"
              variant="soft"
              data-testid="mobile-detail-mode-toggle"
              onClick={() => {
                const next = primaryMode === "chat" ? "term" : "chat";
                setSeg(next);
                recordLocalAgentViewMode(agent.key, next, { isShell: agent.isShell });
              }}
            >
              {primaryMode === "chat" ? <Terminal size={14} /> : <MessageSquareText size={14} />}
              <span>{primaryMode === "chat" ? "终端" : "对话"}</span>
            </PocketButton>
          ) : null}
          <PocketIconButton
            size="sm"
            tooltip="工作区与更多操作"
            aria-label="工作区与更多操作"
            data-testid="mobile-detail-more-btn"
            onClick={() => setDrawerOpen(true)}
          >
            <MoreHorizontal size={18} />
          </PocketIconButton>
        </div>

        {topQuotaAlert ? (
          <button
            type="button"
            className={`mp-quota-alert-banner sev-${topQuotaAlert.severity}`}
            data-testid="mobile-quota-alert-banner"
            title={`${topQuotaAlert.headline} · 点击查看用量与额度详情`}
            onClick={(e) => openUsageCardFromElement(e.currentTarget)}
          >
            <AlertTriangle size={12} className="mp-quota-alert-ic" aria-hidden="true" />
            <span className="truncate">{topQuotaAlert.headline}</span>
            {topQuotaAlert.pace?.projectedExhaustText ? (
              <span className="mp-quota-alert-pace mono">{topQuotaAlert.pace.projectedExhaustText}</span>
            ) : null}
            <ChevronRight size={12} className="mp-quota-alert-arrow" aria-hidden="true" />
          </button>
        ) : null}
      </div>

      <PocketModal
        open={drawerOpen}
        onOpenChange={setDrawerOpen}
        title="会话工作区"
        subtitle={title}
        className="phone-sheet"
        width={380}
      >
        <div className="phone-sheet-body" data-testid="mobile-detail-workspace-drawer">
          <div className="phone-inset">
            <button type="button" className="phone-setting-row" data-testid="mobile-detail-nav-files" onClick={() => { setDrawerOpen(false); setSeg("files"); }}>
              <FolderOpen size={19} /><span>工作区文件</span><ChevronRight size={17} />
            </button>
            <button type="button" className="phone-setting-row" data-testid="mobile-detail-nav-subs" onClick={() => { setDrawerOpen(false); setSeg("subs"); }}>
              <ListChecks size={19} /><span>运行实例与端口</span>{runtimeCount > 0 ? <small>{runtimeCount}</small> : null}<ChevronRight size={17} />
            </button>
            <button type="button" className="phone-setting-row" data-testid="mobile-detail-nav-info" onClick={() => { setDrawerOpen(false); setSeg("info"); }}>
              <Info size={19} /><span>会话信息</span><ChevronRight size={17} />
            </button>
            <button type="button" className="phone-setting-row" data-testid="mobile-detail-find-btn" onClick={() => {
              setDrawerOpen(false);
              const seedQuery = extractSingleLineSelection();
              dispatchPaneFind({ action: "open", ...(seg === "chat" || seg === "term" ? { targetAgentKey: agent.key } : {}), ...(seedQuery ? { seedQuery } : {}) });
            }}>
              <Search size={19} /><span>在当前会话查找</span><ChevronRight size={17} />
            </button>
            {seg === "term" ? (
              <button type="button" className="phone-setting-row" onClick={() => { setDrawerOpen(false); setPadOpen((v) => !v); }}>
                <Keyboard size={19} /><span>{padOpen ? "收起虚拟键盘" : "打开虚拟键盘"}</span><ChevronRight size={17} />
              </button>
            ) : null}
            {!agent.isShell && inlineQuota ? (
              <button type="button" className="phone-setting-row" data-testid="mobile-quota-chip" onClick={(e) => { setDrawerOpen(false); openUsageCardFromElement(e.currentTarget); }}>
                <Gauge size={19} /><span>订阅额度</span><small>{inlineQuota.shortText}</small><ChevronRight size={17} />
              </button>
            ) : null}
            {online ? (
              <button type="button" className="phone-setting-row" onClick={() => { setDrawerOpen(false); void openPortalSurface(agent.deviceId, { kind: "window", title: device?.name ?? title }).catch(() => {}); }}>
                <ScreenShare size={19} /><span>打开远程桌面</span><ChevronRight size={17} />
              </button>
            ) : null}
          </div>
          {online ? (
            <PocketButton variant="danger" onClick={() => { setDrawerOpen(false); setKillOpen(true); }}>
              <Power size={15} /><span>结束当前会话</span>
            </PocketButton>
          ) : null}
        </div>
      </PocketModal>

      <div className="mp-detail-body" style={{ position: "relative" }}>
        <div
          style={
            seg === "chat" || seg === "term"
              ? { flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }
              : { position: "absolute", inset: 0, display: "flex", flexDirection: "column", visibility: "hidden", opacity: 0, pointerEvents: "none", zIndex: -1 }
          }
          aria-hidden={seg !== "chat" && seg !== "term"}
          inert={seg !== "chat" && seg !== "term" ? true : undefined}
        >
          <div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column", position: "relative" }}>
            <AgentDetailPanel
              key={agent.key}
              agent={agent}
              embedded
              mobile
              visible={seg === "chat" || seg === "term"}
              mode={seg === "term" || !chatAllowed ? "term" : "chat"}
              onModeChange={(m) => {
                const next = m === "chat" && !chatAllowed ? "term" : m;
                setSeg(next);
                recordLocalAgentViewMode(agent.key, next, { isShell: agent.isShell });
              }}
              onBack={onBack}
              onOpenWorkbench={onOpenWorkbench}
            />
            {seg === "term" && !padOpen ? (
              <button
                type="button"
                className="mp-snippet-pill"
                style={{
                  position: "absolute",
                  right: 12,
                  bottom: 12,
                  zIndex: 12,
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 4,
                  background: "var(--mp-surface)",
                  boxShadow: "var(--mp-shadow)",
                }}
                onClick={() => setPadOpen(true)}
              >
                <Keyboard size={13} />
                <span>快捷键盘</span>
              </button>
            ) : null}
          </div>
          {seg === "term" && padOpen ? <MobileTermPad onClose={() => setPadOpen(false)} /> : null}
        </div>
        {seg === "files" ? (
          <div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}>
            <Suspense
              fallback={
                <div style={{ flex: 1, display: "flex", alignItems: "center", justifyContent: "center", color: "var(--muted)" }}>
                  <Loader2 size={20} className="spin" aria-label="正在加载文件视图" />
                </div>
              }
            >
              <WorkbenchView agentKey={agent.key} mobileLayout />
            </Suspense>
          </div>
        ) : seg === "subs" ? (
          <div className="mp-scroll">
            {todoList && todoList.items.length > 0 ? (
              <>
                <div className="mp-section-head" style={{ marginTop: 2 }}>
                  <span className="row" style={{ gap: 5, color: "var(--mp-accent-text)" }}>
                    <ListChecks size={13} />
                    <span>任务清单 · {todoList.summary.completed}/{todoList.summary.total}</span>
                  </span>
                </div>
                <div className="mp-card-list" style={{ marginBottom: 12 }}>
                  {todoList.items.map((item, idx) => (
                    <div key={`${item.id}:${idx}`} className="mp-setting-row" style={{ cursor: "default", gap: 8 }}>
                      {item.status === "completed" ? (
                        <CheckCircle2 size={14} style={{ color: "var(--mint-text)", flexShrink: 0 }} />
                      ) : item.status === "in_progress" ? (
                        <Loader2 size={14} style={{ color: "var(--mp-accent-text)", flexShrink: 0 }} />
                      ) : item.status === "cancelled" ? (
                        <XCircle size={14} style={{ color: "var(--faint)", flexShrink: 0 }} />
                      ) : (
                        <Circle size={14} style={{ color: "var(--faint)", flexShrink: 0 }} />
                      )}
                      <span
                        style={{
                          flex: 1,
                          minWidth: 0,
                          fontSize: fs(12.5),
                          color: item.status === "completed" || item.status === "cancelled" ? "var(--faint)" : "var(--mp-ink)",
                          textDecoration: item.status === "completed" || item.status === "cancelled" ? "line-through" : "none",
                        }}
                      >
                        {item.status === "in_progress" && item.activeForm ? item.activeForm : item.content}
                      </span>
                    </div>
                  ))}
                </div>
              </>
            ) : null}

            {processes.length > 0 ? (
              <>
                <div className="mp-section-head" style={{ marginTop: 2 }}>
                  <span className="row" style={{ gap: 5, color: "var(--lav-text)" }}>
                    <Activity size={13} />
                    <span>运行进程 · {processes.length}</span>
                  </span>
                </div>
                <div className="mp-card-list" style={{ marginBottom: 12 }}>
                  {processes.map((proc, idx) => (
                    <button
                      key={`${proc.pid}:${idx}`}
                      type="button"
                      className="mp-setting-row"
                      style={{ cursor: "pointer", gap: 8, width: "100%", textAlign: "left", background: "transparent", border: 0 }}
                      onClick={() => requestOpenProcessDetail(agent.key, proc)}
                    >
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div className="truncate" style={{ fontWeight: 700, fontSize: fs(12.5), color: "var(--mp-ink)" }}>
                          {proc.name}
                        </div>
                        <div className="mono faint truncate" style={{ fontSize: 11, marginTop: 2 }}>
                          PID {proc.pid}
                          {typeof proc.cpuPct === "number" ? ` · ${proc.cpuPct.toFixed(1)}% CPU` : ""}
                          {proc.ports && proc.ports.length > 0 ? ` · ${proc.ports.map((pt) => `:${pt}`).join(" ")}` : ""}
                        </div>
                      </div>
                      <ChevronRight size={14} style={{ color: "var(--mp-faint)", flexShrink: 0 }} />
                    </button>
                  ))}
                </div>
              </>
            ) : null}

            <div className="mp-section-head" style={{ marginTop: 2 }}>
              <span className="row" style={{ gap: 5, color: "var(--mint-text)" }}>
                <Radio size={13} />
                <span>端口 · {ports.length}</span>
              </span>
              <button
                type="button"
                disabled={portsLoading}
                onClick={() => void refreshPorts()}
                style={{ border: 0, background: "none", font: "inherit", fontSize: 12, color: "var(--mp-accent-text)", fontWeight: 700, cursor: "pointer" }}
              >
                {portsLoading ? "检测中…" : "重新检测"}
              </button>
            </div>
            <div className="mp-card-list" style={{ marginBottom: 12 }}>
              {ports.length === 0 ? (
                <div className="faint" style={{ padding: "12px 14px", fontSize: fs(12.5) }}>
                  当前实例暂无监听端口
                </div>
              ) : (
                ports.map((p) => {
                  const displayUrl = p.url || `http://localhost:${p.port}`;
                  const isHttp = p.protocol === "http";
                  return (
                    <div key={`${p.pid}:${p.port}`} className="mp-setting-row" style={{ cursor: "default", gap: 8 }}>
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div className="row" style={{ gap: 6 }}>
                          <Radio size={12} style={{ color: "var(--mint-text)", flexShrink: 0 }} />
                          <span className="mono" style={{ fontWeight: 800, fontSize: fs(13), color: "var(--mint-text)" }}>
                            :{p.port}
                          </span>
                          <span className="truncate" style={{ fontWeight: 700, fontSize: fs(13), color: "var(--mp-ink)" }}>
                            {p.title || p.processName}
                          </span>
                        </div>
                        <div className="mono faint" style={{ fontSize: 11, marginTop: 2 }}>
                          {p.processName} · {isHttp ? "HTTP" : "TCP"}
                        </div>
                      </div>
                      <div className="row" style={{ gap: 6, flexShrink: 0 }}>
                        {isHttp ? (
                          <PocketButton
                            size="sm"
                            variant="soft"
                            onClick={() => {
                              void openPortalSurface(agent.deviceId, {
                                agent: agent.key,
                                kind: "browser",
                                url: displayUrl,
                                title: p.title || `:${p.port} (${p.processName})`,
                              })
                                .then(() => toast(`已通过远端小窗打开 :${p.port}`))
                                .catch((e: Error) => toast(e.message || "打开远端端口失败", true));
                            }}
                          >
                            <ScreenShare size={12} />
                            <span>预览</span>
                          </PocketButton>
                        ) : null}
                        <PocketIconButton
                          size="sm"
                          tooltip="复制地址"
                          onClick={() => {
                            void copyToClipboard(displayUrl).then((ok) => toast(ok ? `已复制 ${displayUrl}` : "复制失败", !ok));
                          }}
                        >
                          <Copy size={13} />
                        </PocketIconButton>
                        <PocketIconButton
                          size="sm"
                          tooltip={`停止 :${p.port}`}
                          disabled={stoppingPort === p.port}
                          onClick={() => void stopPort(p)}
                        >
                          <Square size={12} style={{ color: "var(--mp-error)" }} />
                        </PocketIconButton>
                      </div>
                    </div>
                  );
                })
              )}
            </div>

            <div className="mp-section-head">
              <span className="row" style={{ gap: 5 }}>
                <Bot size={14} />
                <span>子 Agent · {subs.length || agent.subagents || 0}</span>
              </span>
              {subs.some((x) => x.status === "working") ? (
                <span className="faint" style={{ fontSize: 11.5 }}>
                  {subs.filter((x) => x.status === "working").length} 进行中
                </span>
              ) : null}
            </div>
            {subsLoading ? (
              <div className="faint" style={{ padding: 16, textAlign: "center" }}>正在加载子 Agent…</div>
            ) : subs.length === 0 ? (
              <EmptyState mood="hello" title="暂无子 Agent" body="该实例还没有派生子 Agent 任务。" />
            ) : (
              <div className="mp-card-list">
                {subs.map((sub) => {
                  const disp = parseSubagentDisplay(sub);
                  const working = sub.status === "working";
                  return (
                    <div key={sub.key} className="mp-setting-row" style={{ cursor: "default", alignItems: "flex-start", gap: 10 }}>
                      <span className={`sub-dot ${working ? "working" : "done"}`} style={{ marginTop: 6 }} />
                      <div style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", gap: 4 }}>
                        <div className="row" style={{ gap: 6, minWidth: 0 }}>
                          {disp.roleLabel ? (
                            <span className={`sub-role-chip tone-${disp.roleTone}`}>{disp.roleLabel}</span>
                          ) : null}
                          <span className="truncate" style={{ fontWeight: 700, fontSize: fs(13.5), color: "var(--mp-ink)" }}>
                            {disp.headline}
                          </span>
                        </div>
                        <div className="inst-pop-sub-meta">
                          {sub.model ? (
                            <>
                              <ModelBrandIcon model={sub.model} size={11} />
                              <span className="mono truncate">{sub.model}</span>
                            </>
                          ) : null}
                          {sub.steps ? (
                            <>
                              {sub.model ? <span>·</span> : null}
                              <span>{sub.steps} 步</span>
                            </>
                          ) : null}
                          {sub.updatedAt ? (
                            <>
                              {sub.model || sub.steps ? <span>·</span> : null}
                              <span>{relTime(sub.updatedAt)}</span>
                            </>
                          ) : null}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        ) : seg === "info" ? (
          <div className="mp-scroll">
            <div className="stack" style={{ gap: 12 }}>
              <div className="mp-card stack" style={{ gap: 8 }}>
                <div style={{ fontWeight: 800, fontSize: fs(14) }}>会话信息</div>
                <div className="between" style={{ fontSize: fs(13) }}>
                  <span className="faint">助手类型</span>
                  <span className="mono">{agent.harness}</span>
                </div>
                {sanitizePlausibleModelId(agent.model) ? (
                  <div className="between" style={{ fontSize: fs(13) }}>
                    <span className="faint">当前模型</span>
                    <span className="mono truncate" style={{ maxWidth: "64%" }}>{sanitizePlausibleModelId(agent.model)}</span>
                  </div>
                ) : null}
                {agent.turn ? (
                  <div className="between" style={{ fontSize: fs(13) }}>
                    <span className="faint">对话轮次</span>
                    <span className="num">第 {agent.turn} 轮</span>
                  </div>
                ) : null}
                {costText ? (
                  <div className="between" style={{ fontSize: fs(13) }}>
                    <span className="faint">累计花费</span>
                    <span className="num">{costText}</span>
                  </div>
                ) : null}
                <div className="between" style={{ fontSize: fs(13) }}>
                  <span className="faint">最近更新</span>
                  <span>{relTime(agent.updatedAt)}</span>
                </div>
              </div>

              {agent.cwd ? (
                <div className="mp-card stack" style={{ gap: 10 }}>
                  <div style={{ fontWeight: 800, fontSize: fs(14) }}>工作目录</div>
                  <div className="mono" style={{ fontSize: 12, color: "var(--mp-muted)", wordBreak: "break-all" }}>
                    {agent.cwd}
                  </div>
                  <div className="row wrap" style={{ gap: 8 }}>
                    <PocketButton
                      size="sm"
                      variant="soft"
                      onClick={() => {
                        void copyToClipboard(agent.cwd!).then((ok) => toast(ok ? "路径已复制" : "复制失败", !ok));
                      }}
                    >
                      <Copy size={13} />
                      复制路径
                    </PocketButton>
                    {onOpenWorkbench ? (
                      <PocketButton size="sm" variant="primary" onClick={() => onOpenWorkbench(agent.key)}>
                        <FolderOpen size={13} />
                        查看文件
                      </PocketButton>
                    ) : null}
                  </div>
                </div>
              ) : null}

              <div className="mp-card stack" style={{ gap: 8 }}>
                <div style={{ fontWeight: 800, fontSize: fs(14) }}>终端控制</div>
                <div className="row wrap" style={{ gap: 8 }}>
                  <PocketButton
                    size="sm"
                    variant="soft"
                    onClick={() => {
                      void rpcCall(agent.deviceId, "terminal.interrupt", { agent: agent.key })
                        .then(() => toast("已发送中断信号 (Ctrl+C)"))
                        .catch((e) => toast((e as Error).message, true));
                    }}
                  >
                    <Square size={13} />
                    中断任务
                  </PocketButton>
                  <PocketButton size="sm" variant="danger" onClick={() => setKillOpen(true)}>
                    <Power size={13} />
                    关闭终端
                  </PocketButton>
                </div>
              </div>
            </div>
          </div>
        ) : null}
      </div>

      <PocketModal
        open={killOpen}
        onOpenChange={setKillOpen}
        title="关闭终端？"
        subtitle="关闭后将终止该终端内正在运行的进程，未保存的进度会丢失。"
        width={380}
      >
        <div className="row" style={{ justifyContent: "flex-end", gap: 8 }}>
          <PocketButton variant="ghost" onClick={() => setKillOpen(false)}>取消</PocketButton>
          <PocketButton
            variant="danger"
            onClick={() => {
              setKillOpen(false);
              void rpcCall(agent.deviceId, "terminal.kill", { agent: agent.key })
                .then(() => onBack())
                .catch((e) => toast((e as Error).message, true));
            }}
          >
            关闭并结束
          </PocketButton>
        </div>
      </PocketModal>
      <ProcessDetailModalHost agent={agent} />
    </div>
  );
}
