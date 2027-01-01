import { useMemo, useState } from "react";
import { Activity, Bot, Laptop, Mic, ShieldCheck } from "lucide-react";
import {
  adminApi,
  fmtAgo,
  fmtTime,
  fmtTokens,
  type AdminOverview,
  type AgentStatus,
  type Device,
} from "../lib/api";
import { XiaoyangOrb, VendorAvatar, resolveVendor } from "../components/MascotAndVendor";
import {
  EmptyState,
  PocketButton,
  PocketCard,
  PocketSelect,
  PocketSwitch,
  StatusPill,
  useToast,
} from "../components/ui/PocketUI";

const STATE_LABEL: Record<string, { label: string; cls: string }> = {
  done: { label: "已完成", cls: "working" },
  running: { label: "进行中", cls: "lavender" },
  pending: { label: "待确认", cls: "warn" },
  failed: { label: "失败", cls: "blocked" },
  cancelled: { label: "已取消", cls: "" },
  expired: { label: "已过期", cls: "" },
};

export function OverviewView({
  overview,
  assistantName,
  devices,
  dark,
  onReload,
  onGoVoice,
  onGoDevices,
}: {
  overview: AdminOverview;
  assistantName: string;
  devices: Device[];
  dark: boolean;
  onReload: () => Promise<void>;
  onGoVoice: () => void;
  onGoDevices: () => void;
}) {
  const toast = useToast();
  const [hostFilter, setHostFilter] = useState("");
  const [statusFilter, setStatusFilter] = useState<"" | AgentStatus>("");
  const [showShells, setShowShells] = useState(false);
  const [confirmBusy, setConfirmBusy] = useState(false);

  const hosts = useMemo(() => devices.filter((d) => d.kind === "host"), [devices]);

  const counts = useMemo(() => {
    const base = overview.agentList.filter(
      (a) => (showShells || !a.isShell) && (!hostFilter || a.deviceId === hostFilter),
    );
    return {
      blocked: base.filter((a) => a.status === "blocked").length,
      working: base.filter((a) => a.status === "working").length,
      done: base.filter((a) => a.status === "done").length,
      total: base.length,
    };
  }, [overview.agentList, showShells, hostFilter]);

  const visibleAgents = useMemo(() => {
    const order: Record<AgentStatus, number> = { blocked: 0, working: 1, done: 2, idle: 3, unknown: 4 };
    return overview.agentList
      .filter((a) => (showShells || !a.isShell) && (!hostFilter || a.deviceId === hostFilter))
      .filter((a) => (!statusFilter ? true : a.status === statusFilter))
      .slice()
      .sort((a, b) => (order[a.status] ?? 9) - (order[b.status] ?? 9) || (b.updatedAt || 0) - (a.updatedAt || 0));
  }, [overview.agentList, showShells, hostFilter, statusFilter]);

  const toggleConfirm = async (checked: boolean) => {
    setConfirmBusy(true);
    try {
      await adminApi.setConfirm(checked ? "always" : "never");
      await onReload();
      toast(checked ? "操作前确认已开启" : "操作前确认已关闭");
    } catch (e) {
      toast((e as Error).message, true);
    } finally {
      setConfirmBusy(false);
    }
  };

  const mascotMood = counts.blocked > 0 ? "waiting" : counts.working > 0 ? "working" : "yay";
  const hostOptions = [
    { value: "", label: "全部电脑" },
    ...hosts.map((h) => ({ value: h.id, label: h.name })),
  ];

  const filters = [
    { id: "", label: "全部", value: counts.total, tone: "all" },
    { id: "blocked", label: "待处理", value: counts.blocked, tone: "wait" },
    { id: "working", label: "工作中", value: counts.working, tone: "work" },
    { id: "done", label: "已完成", value: counts.done, tone: "done" },
  ] as const;
  const { assistant, voice, last24h } = overview;

  return (
    <div className="workspace-grid">
      <div className="stack">
        <PocketCard className="fleet">
          <div className="pk-card-head">
            <h3 className="pk-card-title"><Bot size={18} />在线 Agent</h3>
            <div className="fleet-controls">
              <label className="row muted">
                显示普通终端
                <PocketSwitch checked={showShells} onCheckedChange={setShowShells} label="显示普通终端" />
              </label>
              <PocketSelect value={hostFilter} onValueChange={setHostFilter} options={hostOptions} ariaLabel="筛选电脑" />
            </div>
          </div>
          <div className="fleet-filters" role="group" aria-label="按状态筛选">
            {filters.map(({ id, label, value, tone }) => (
              <PocketButton variant="ghost" key={tone}
                className={`bento-tile ${tone}${statusFilter === id ? " active-filter" : ""}`}
                aria-pressed={statusFilter === id} onClick={() => setStatusFilter(s => s === id ? "" : id)}>
                {label} <span className="num">{value}</span>
              </PocketButton>
            ))}
          </div>
          {visibleAgents.length ? (
            <div className="agents-grid">
              {visibleAgents.map(a => {
                const title = a.title || a.name || a.localId;
                const headline = a.where ? a.where + " · " + title : title;
                const vendor = resolveVendor(a.harness, a.isShell);
                const note = a.statusNote || a.preview;
                const pct = a.contextTokens && a.contextLimit
                  ? Math.max(0, Math.min(100, Math.round(a.contextTokens / a.contextLimit * 100))) : 0;
                return (
                  <article key={a.key} className="agent-card" data-status={a.status}>
                    <VendorAvatar harness={a.harness} isShell={a.isShell} dark={dark} size={36} />
                    <div className="grow">
                      <div className="between">
                        <strong className="truncate" title={headline}>{headline}</strong>
                        <StatusPill status={a.status} errored={a.errored} />
                      </div>
                      <div className="agent-meta">
                        <span>{vendor.label} · {a.deviceName || a.deviceId}</span>
                        {a.turn ? <span>第 {a.turn} 轮</span> : null}
                        <span className="num">{fmtAgo(a.updatedAt)}</span>
                      </div>
                      {note && <p className="agent-note">{note}</p>}
                      <div className="agent-meta">
                        {a.model && <span>{a.model}</span>}
                        {!!a.subagents && <span>{a.subagents} 个子任务</span>}
                        {!!a.queued && <span>{a.queued} 个排队中</span>}
                        {!!a.costUsd && a.costUsd > 0 && <span className="num">${a.costUsd.toFixed(2)}</span>}
                        {pct > 0 && <span className="agent-context num">
                          <meter value={pct} max={100} aria-label="上下文占用" />
                          {fmtTokens(a.contextTokens)} / {fmtTokens(a.contextLimit)} · {pct}%
                        </span>}
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>
          ) : (
            <EmptyState mood="sleepy" title="暂时没有符合条件的在线 Agent"
              hint={statusFilter || hostFilter ? "选择全部状态或切换电脑查看其他会话。" : "电脑连接后，在线会话会显示在这里。"} />
          )}
        </PocketCard>

        <PocketCard className="activity-log">
          <div className="pk-card-head">
            <h3 className="pk-card-title"><Activity size={18} />最近操作</h3>
            <span className="faint num">{overview.actions.length} 条</span>
          </div>
          {overview.actions.length ? (
            <ol>
              {overview.actions.map(act => {
                const state = STATE_LABEL[act.state] ?? { label: act.state, cls: "" };
                return (
                  <li key={act.id}>
                    <span className="num muted">{fmtTime(act.createdAt)}</span>
                    <span className={"pk-pill " + state.cls}>{state.label}</span>
                    <div>{act.summary}{act.result && <div className="muted">{act.result}</div>}</div>
                  </li>
                );
              })}
            </ol>
          ) : <div className="muted">暂无操作记录</div>}
        </PocketCard>
      </div>

      <PocketCard className="assistant-status">
        <div className="assistant-identity">
          <XiaoyangOrb mood={mascotMood} size={50} />
          <div className="grow">
            <h3 className="truncate" title={assistantName}>{assistantName}</h3>
            <div className="row muted">
              <i className={assistant.ready ? "ready" : "pending"} />
              {assistant.ready ? "助理在线" : "尚未配置模型"}
            </div>
          </div>
        </div>
        <div className="assistant-links">
          <PocketButton variant="ghost" size="sm" onClick={onGoVoice}>
            <Mic size={14} /><span className="truncate">{voice ? voice.voice || voice.provider : "语音关闭"}</span>
          </PocketButton>
          <PocketButton variant="ghost" size="sm" onClick={onGoDevices}>
            <Laptop size={14} /><span className="num">设备 {overview.online}/{overview.devices}</span>
          </PocketButton>
        </div>
        <section>
          <div className="between">
            <h4 className="row"><ShieldCheck size={16} />操作前确认</h4>
            <PocketSwitch checked={assistant.confirm === "always"} disabled={confirmBusy}
              label={assistantName + "动手前先问我"} onCheckedChange={toggleConfirm} />
          </div>
          <p className="muted">{assistant.confirm === "always"
            ? "执行设备操作前先请求确认，通话中除外。" : "收到明确指令后直接执行，并汇报结果。"}</p>
        </section>
        <section>
          <h4>模型顺序</h4>
          {assistant.models.length ? assistant.models.map((model, index) => (
            <div className="assistant-model" key={model + index}>
              <span>{index === 0 ? "主模型" : "备用 " + index}</span>
              <strong>{model}</strong>
            </div>
          )) : <p className="muted">请在「模型与服务商」设置主模型。</p>}
        </section>
        <section className="between wrap">
          <h4>过去 24 小时</h4>
          <div className="assistant-events num">
            <span className={last24h.warn ? "warn" : ""}>警告 <strong>{last24h.warn}</strong></span>
            <span className={last24h.error ? "error" : ""}>错误 <strong>{last24h.error}</strong></span>
          </div>
        </section>
      </PocketCard>
    </div>
  );
}
