import { useState } from "react";
import { Contact, MessageCircle, Newspaper, Rss, SlidersHorizontal, Users, X } from "lucide-react";
import {
  channelLabelOf,
  liveStageStatusText,
  type AssistantPhoneLiveActivity,
  type AssistantPhoneThread,
} from "../lib/assistantPhoneState";
import type { PhoneTeamContact } from "@herdr-pocket/protocol";
import type { InboxRow } from "../lib/phoneInbox";
import type { InboxFilter } from "../lib/phoneNavigation";
import { formatTeaClock, resolveTeaAvatarSrc } from "../lib/teaHouse";
import { PhoneCircularAvatar } from "./PhoneCircularAvatar";
import { PhoneInboxEmpty, type EmptySources } from "./PhoneInboxEmpty";
import { PocketButton, PocketIconButton } from "./PocketUI";
import { SocialBrandIcon } from "./SocialBrandIcons";

const filters: ReadonlyArray<[InboxFilter, string]> = [
  ["all", "全部"], ["team", "助理"], ["partners", "伙伴"], ["social", "外部应用"],
];

export function PhoneInboxFilters({ filter, partners, accountName, onFilter }: {
  filter: InboxFilter;
  partners: boolean;
  accountName?: string;
  onFilter: (filter: InboxFilter) => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const visibleFilters = filters.filter(([key]) => partners || key !== "partners");
  const activeLabel = visibleFilters.find(([key]) => key === filter)?.[1] ?? "全部";
  return (
    <div className="ap-inbox-filter-single" style={{ position: "relative", display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6, padding: "4px 10px 2px" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
        <span className="faint" style={{ fontSize: 12, fontWeight: 600 }} data-testid="phone-active-filter-label">
          {filter === "all" ? "全部消息" : `${activeLabel}消息`}
        </span>
        {accountName ? (
          <PocketButton variant="ghost" className="ap-inbox-choice" data-testid="phone-clear-account"
            aria-label={"取消账号筛选：" + accountName} onClick={() => onFilter("social")}>
            <span className="truncate">{accountName}</span><X size={13} aria-hidden />
          </PocketButton>
        ) : null}
      </div>
      <PocketIconButton
        size="sm"
        aria-label="筛选消息分类"
        title="筛选消息"
        aria-expanded={menuOpen}
        active={menuOpen || filter !== "all"}
        data-testid="phone-filter-toggle"
        onClick={() => setMenuOpen((v) => !v)}
      >
        <SlidersHorizontal size={14} />
      </PocketIconButton>
      {menuOpen ? (
        <nav
          className="ap-inbox-filter-popover"
          aria-label="筛选消息"
          data-testid="phone-filter-popover"
          style={{
            position: "absolute", right: 10, top: "100%", zIndex: 30, marginTop: 4,
            display: "flex", flexDirection: "column", gap: 2, padding: 4, minWidth: 112,
            borderRadius: 10, background: "var(--surface)", border: "1px solid var(--divider)", boxShadow: "var(--shadow-md)",
          }}
        >
          {visibleFilters.map(([key, label]) => (
            <PocketButton key={key} variant="ghost" size="sm" aria-pressed={filter === key}
              data-testid={"phone-filter-" + key}
              style={{ justifyContent: "flex-start" }}
              onClick={() => { onFilter(key); setMenuOpen(false); }}>
              {label}
            </PocketButton>
          ))}
        </nav>
      ) : null}
    </div>
  );
}

function threadLabel(thread: AssistantPhoneThread, live: string, name: string) {
  if (live) return live;
  if (thread.takenOver || thread.status === "taken_over") return "已接管";
  if (thread.status === "pending_approval") return "等你确认";
  const latest = thread.messages[thread.messages.length - 1];
  const ownerTakeover = latest ? latest.senderKind === "owner_takeover" : thread.senderSummary === "你代发";
  if (latest?.deliveryState === "unverified") return ownerTakeover ? "你代发待核实" : name + "待核实";
  if (latest?.deliveryState === "failed") return ownerTakeover ? "你代发失败" : name + "发送失败";
  if (latest?.deliveryState === "sending") return ownerTakeover ? "你代发中" : name + "发送中";
  if (thread.status === "replied") return ownerTakeover ? "你已代发" : name + "已回复";
  return "待回复";
}

interface InboxProps extends EmptySources {
  rows: InboxRow[];
  filter: InboxFilter;
  name: string;
  onRead: (threadId: string) => void;
  onTeam: (roomId: string) => void;
  teamAvatar: (contact: PhoneTeamContact) => string | undefined;
  onPartner: (roomId: string) => void;
  onBrief: (key: string) => void;
  liveThread?: string;
  liveStatus: string;
  traces?: readonly AssistantPhoneLiveActivity[];
}

function describe(row: InboxRow, props: InboxProps) {
  const time = row.at != null ? formatTeaClock(row.at) : "";
  if (row.kind === "updates") {
    const { item, source } = row.brief;
    return {
      title: item.title, time, snippet: item.summary || source.name, label: "动态 · " + source.name,
      icon: <Newspaper size={20} />, badge: <Rss size={13} />, unread: 0,
      id: "phone-update-row", onClick: () => props.onBrief(row.key),
    };
  }
  if (row.kind === "team") {
    const group = row.room.kind === "group";
    const other = group ? undefined : row.room.members.find(m => m.id !== props.assistantId);
    return {
      title: row.room.name, time, snippet: row.room.preview || "开始对话", label: group ? "助理群" : "助理私聊",
      avatar: other && props.teamAvatar(other),
      icon: group ? <Users size={20} /> : <Contact size={20} />, badge: <MessageCircle size={13} />,
      unread: row.room.unread, id: "phone-team-row-" + row.room.roomId, onClick: () => props.onTeam(row.room.roomId),
    };
  }
  if (row.kind === "partners") {
    const group = row.room.kind === "group";
    return {
      title: row.room.title, time, snippet: row.preview, label: group ? "伙伴群" : "伙伴私聊",
      avatar: group ? undefined : resolveTeaAvatarSrc(row.avatarId),
      icon: <Users size={20} />, badge: <Contact size={14} />, unread: row.unread,
      id: "phone-partner-row", onClick: () => props.onPartner(row.room.id),
    };
  }
  const { thread } = row;
  const live = props.liveThread === thread.id ? props.liveStatus : "";
  const channel = thread.channelLabel || channelLabelOf(thread.channel);
  return {
    title: thread.title, time: thread.timeLabel || time,
    snippet: (thread.senderSummary ? thread.senderSummary + "：" : "") + thread.snippet,
    label: channel + " · " + threadLabel(thread, live, props.name), live, status: thread.status,
    avatar: thread.groupAvatarUrl, icon: thread.chatType === "group" ? <Users size={20} /> : <MessageCircle size={20} />,
    badge: <SocialBrandIcon brand={thread.channel} size={14} />, unread: thread.unreadCount,
    id: "assistant-phone-row-" + thread.id, onClick: () => props.onRead(thread.id),
  };
}

function PhoneTraceStrip({
  traces,
  onOpenThread,
}: {
  traces: readonly AssistantPhoneLiveActivity[];
  onOpenThread: (threadId: string) => void;
}) {
  if (!traces.length) return null;
  const visible = traces.slice(0, 3);
  return (
    <div
      className="ap-trace-strip"
      data-testid="assistant-phone-trace-strip"
      role="region"
      aria-label="最近处理轨迹"
      style={{ display: "flex", flexWrap: "wrap", gap: 6, padding: "6px 10px 4px" }}
    >
      {visible.map((trace) => {
        const label = liveStageStatusText(trace);
        if (!label) return null;
        const tone = trace.stage === "failed" || trace.stage === "unverified" ? "warn" : "normal";
        return trace.threadId ? (
          <PocketButton
            key={trace.opId}
            size="sm"
            variant="ghost"
            data-testid={`assistant-phone-trace-${trace.opId}`}
            data-stage={trace.stage}
            data-tone={tone}
            onClick={() => onOpenThread(trace.threadId!)}
          >
            <span className="truncate">{label}</span>
          </PocketButton>
        ) : (
          <span
            key={trace.opId}
            className="ap-status-chip truncate"
            data-testid={`assistant-phone-trace-${trace.opId}`}
            data-stage={trace.stage}
            data-tone={tone}
          >
            {label}
          </span>
        );
      })}
    </div>
  );
}

export function RadioPhoneInbox(props: InboxProps) {
  // Rows already carry current status. Only show outstanding exceptions here;
  // successful deliveries belong to the activity timeline, not a second inbox.
  const seen = new Set<string>();
  const traces = (props.filter === "all" || props.filter === "social" ? props.traces ?? [] : []).filter(trace => {
    const id = trace.threadId || trace.opId;
    if (seen.has(id) || props.liveThread === id) return false;
    seen.add(id);
    return (trace.stage === "failed" || trace.stage === "unverified")
      && (!trace.threadId || props.rows.some(r => r.kind === "social" && r.thread.id === id));
  });
  if (!props.rows.length) {
    return (
      <>
        <PhoneTraceStrip traces={traces} onOpenThread={props.onRead} />
        <PhoneInboxEmpty accounts={props.accounts} assistantId={props.assistantId} filter={props.filter} />
      </>
    );
  }
  return (
    <>
      <PhoneTraceStrip traces={traces} onOpenThread={props.onRead} />
      <ul className="ap-thread-list" aria-label="会话">
        {props.rows.map((row) => {
          const entry = describe(row, props);
          return (
            <li key={row.key}>
              <PocketButton variant="ghost" className={"ap-row" + (entry.live ? " is-live-target" : "")}
                data-testid={entry.id} onClick={entry.onClick}>
                <span className="ap-row-avatar-wrap">
                  {row.kind === "social" ? (
                    <PhoneCircularAvatar
                      src={entry.avatar}
                      name={entry.title}
                      kind={row.thread.chatType === "group" || row.thread.chatType === "thread" ? "group" : "external"}
                      size={36}
                      className="ap-row-avatar-img"
                    />
                  ) : entry.avatar ? (
                    <img src={entry.avatar} alt="" className="ap-row-avatar-img" loading="lazy" />
                  ) : <span className="ap-row-avatar" aria-hidden>{entry.icon}</span>}
                  <span className="ap-row-source-badge" aria-hidden>{entry.badge}</span>
                </span>
                <span className="ap-row-main">
                  <span className="ap-row-top">
                    <strong className="ap-row-title truncate">{entry.title}</strong>
                    {entry.time && <time className="ap-row-time mono">{entry.time}</time>}
                  </span>
                  <span className="ap-row-snippet truncate">{entry.snippet}</span>
                  <span className="ap-row-foot">
                    <span className="ap-status-chip truncate" data-status={entry.status}>{entry.label}</span>
                    {entry.unread > 0 && (
                      <span className="ap-unread-pill mono" aria-label={entry.unread + " 条未读"}>
                        {entry.unread > 99 ? "99+" : entry.unread}
                      </span>
                    )}
                  </span>
                </span>
              </PocketButton>
            </li>
          );
        })}
      </ul>
    </>
  );
}
