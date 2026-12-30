import { useMemo, useState } from "react";
import { CalendarClock, GitBranch, Loader2, Radio, RefreshCw, Rss, Trash2, Webhook } from "lucide-react";
import { ASSISTANT_SOURCE_META, addAssistantSource, assistantSourcesStore, refreshAssistantSource,
  removeAssistantSource, setPocketInternalSourceEnabled, toggleAssistantSource } from "../lib/assistantSourcesStore";
import { acknowledgeAgentAttention } from "../lib/attentionCenter";
import { liveStore } from "../lib/store";
import { importUpstreamItemToBoard, taskBoardStore } from "../lib/taskBoardStore";
import { PocketButton, PocketInput, PocketSwitch } from "./PocketUI";
import { useAssistantFleet } from "./useAssistantFleet";
import "../styles/phone-subscription-editor.css";

const choices = [
  ["rss", "RSS / Atom", Rss],
  ["github", "仓库动态", GitBranch],
  ["webhook", "外部推送", Webhook],
  ["custom", "自定义", Radio],
] as const;
type SourceKind = (typeof choices)[number][0];

function LiveSources() {
  const enabled = assistantSourcesStore.use(s => s.pocketInternalEnabled);
  const tasks = taskBoardStore.use(s => s.tasks);
  const devices = liveStore.use(s => s.devices);
  const fleet = useAssistantFleet();
  const upcoming = useMemo(() => tasks
    .filter(t => t.status !== "done" && (t.triggerAssistant || t.scheduledTime || t.triggerAt))
    .sort((a,b) => a.dateKey.localeCompare(b.dateKey) || (a.scheduledTime ?? "").localeCompare(b.scheduledTime ?? "")), [tasks]);
  const active = [...fleet.blocked, ...fleet.working];
  return <>
    <div className="phone-feed-line">
      <strong>电脑与会话动态</strong>
      <PocketSwitch checked={enabled} onCheckedChange={setPocketInternalSourceEnabled} label="电脑与会话动态" />
    </div>
    {enabled && <details>
      <summary>当前会话 · {active.length}</summary>
      {active.length === 0 && <p>暂无进行中或待确认的任务</p>}
      {active.map(a => <p key={a.key}>
        {a.title || a.localId} · {devices[a.deviceId]?.name || a.deviceId} · {fleet.blocked.includes(a) ? "等你确认" : "运行中"}
        {fleet.blocked.includes(a) && <PocketButton size="sm" variant="ghost" onClick={() => acknowledgeAgentAttention(a.key, a)}
          data-testid="phone-feed-seen">标为已读</PocketButton>}
      </p>)}
    </details>}
    <details data-testid="assistant-source-calendar">
      <summary><CalendarClock size={14} /> 日历定时任务 · {upcoming.length}</summary>
      {upcoming.length === 0 && <p>暂无定时任务</p>}
      {upcoming.map(t => <p key={t.id}>{t.dateKey} {t.scheduledTime} · {t.title}{t.triggerAssistant ? " · 自动提醒" : ""}</p>)}
    </details>
  </>;
}

// The source form, its feedback and all expanded records stay on this screen.
// No desktop picker, toast, navigation or follow-up dialog is needed.
export function PhoneSubscriptionEditor() {
  const sources = assistantSourcesStore.use(s => s.sources);
  const feeds = taskBoardStore.use(s => s.feeds);
  const [kind, setKind] = useState<SourceKind>("rss");
  const [releases, setReleases] = useState(true);
  const [name, setName] = useState("");
  const [target, setTarget] = useState("");
  const [description, setDescription] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const refresh = async (id: string) => {
    setBusy(id);
    try {
      const n = await refreshAssistantSource(id);
      setNotice(n ? "已拉取 " + n + " 条动态" : "已检查订阅状态");
    } catch {
      setNotice("订阅已保留，暂时无法读取动态");
    } finally {
      setBusy(null);
    }
  };
  function create() {
    if (!target.trim() || busy) return;
    const source = addAssistantSource({
      kind, name: name.trim() || target.trim(), target: target.trim(), description: description.trim() || undefined,
      ...(kind === "github" ? { feedKind: releases ? "github-releases" : "github-issues" } : {}),
    });
    setName(""); setTarget(""); setDescription("");
    setNotice("已添加订阅");
    if (source.linkedFeedId) void refresh(source.id);
  }
  return <section className="phone-feed-editor" data-testid="assistant-sources-panel">
    <div className="phone-feed-form" data-testid="assistant-add-source-inline">
      <div className="phone-feed-options" role="group" aria-label="订阅类型">
        {choices.map(([id, label, Icon]) => (
          <PocketButton key={id} size="sm" variant="ghost" aria-pressed={kind === id}
            onClick={() => setKind(id)}><Icon size={14} />{label}</PocketButton>
        ))}
      </div>
      {kind === "github" && <div className="phone-feed-options" role="group" aria-label="订阅内容">
        <PocketButton size="sm" variant="ghost" aria-pressed={releases} onClick={() => setReleases(true)}>版本发布</PocketButton>
        <PocketButton size="sm" variant="ghost" aria-pressed={!releases} onClick={() => setReleases(false)}>问题与讨论</PocketButton>
      </div>}
      <label>订阅地址或标识<PocketInput value={target} onChange={e => setTarget(e.target.value)}
        autoComplete="off" spellCheck={false} placeholder={ASSISTANT_SOURCE_META[kind].placeholder} /></label>
      <label>名称（可选）<PocketInput value={name} onChange={e => setName(e.target.value)} /></label>
      <label>备注（可选）<PocketInput value={description} onChange={e => setDescription(e.target.value)} /></label>
      <PocketButton variant="primary" data-testid="assistant-add-source-btn"
        disabled={!target.trim() || !!busy} onClick={create}>确认订阅</PocketButton>
    </div>
    {notice && <span role="status">{notice}</span>}
    <LiveSources />
    {sources.map(src => {
      const feed = feeds.find(f => f.id === src.linkedFeedId);
      return <section className="phone-feed-entry" key={src.id}>
        <div className="phone-feed-line">
          <strong className="truncate">{src.name}</strong>
          {src.linkedFeedId && <PocketButton size="sm" variant="ghost" disabled={!!busy} aria-label="刷新订阅"
            onClick={() => void refresh(src.id)}>
            {busy === src.id ? <Loader2 size={14} /> : <RefreshCw size={14} />}
          </PocketButton>}
          <PocketSwitch checked={src.enabled} label={src.name} onCheckedChange={v => toggleAssistantSource(src.id,v)} />
          <PocketButton size="sm" variant="ghost" aria-label="移除订阅" disabled={busy === src.id}
            onClick={() => setRemoving(src.id)}><Trash2 size={14} /></PocketButton>
        </div>
        {removing === src.id && <div className="phone-feed-line">
          <span>确认移除？</span>
          <PocketButton size="sm" variant="ghost" onClick={() => setRemoving(null)}>取消</PocketButton>
          <PocketButton size="sm" variant="soft" onClick={() => {
            removeAssistantSource(src.id); setRemoving(null); setNotice("已移除订阅");
          }}>移除</PocketButton>
        </div>}
        {src.lastError && <p>同步异常，请检查订阅地址</p>}
        {src.enabled && feed?.enabled && feed.items.filter(item => item.feedId === feed.id).slice(0,3).map(item => (
          <div key={item.id} className="phone-feed-line v3-src-feed-row">
            <span className="truncate">{item.title}</span>
            <PocketButton
              size="sm"
              variant="ghost"
              disabled={Boolean(item.importedTaskId)}
              data-testid={`phone-feed-to-task-${item.id}`}
              onClick={() => {
                const created = importUpstreamItemToBoard(feed.id, item.id);
                setNotice(created ? "已加入日历任务" : "订阅条目已变更");
              }}
            >
              {item.importedTaskId ? "已转任务" : "转任务"}
            </PocketButton>
          </div>
        ))}
      </section>;
    })}
  </section>;
}
