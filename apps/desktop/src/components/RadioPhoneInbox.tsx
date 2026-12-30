import { Contact, MessageCircle, Newspaper, Rss, Users, X } from "lucide-react";
import {
  channelLabelOf,
  liveStageStatusText,
  type AssistantPhoneLiveActivity,
  type AssistantPhoneThread,
} from "../lib/assistantPhoneState";
import type { InboxRow } from "../lib/phoneInbox";
import type { InboxFilter } from "../lib/phoneNavigation";
import { formatTeaClock, resolveTeaAvatarSrc } from "../lib/teaHouse";
import { PhoneInboxEmpty, type EmptySources } from "./PhoneInboxEmpty";
import { PocketButton } from "./PocketUI";
import { SocialBrandIcon } from "./SocialBrandIcons";

const filters: ReadonlyArray<[InboxFilter, string]> = [
  ["all", "全部"], ["partners", "伙伴"], ["social", "外部应用"], ["updates", "动态"],
];

export function PhoneInboxFilters({ filter, partners, accountName, onFilter }: {
  filter: InboxFilter;
  partners: boolean;
  accountName?: string;
  onFilter: (filter: InboxFilter) => void;
}) {
  return (
    <>
      <nav className="ap-inbox-filter" aria-label="筛选消息">
        {filters.map(([key, label]) => (partners || key !== "partners") && (
          <PocketButton key={key} variant="ghost" aria-pressed={filter === key}
            data-testid={"phone-filter-" + key} onClick={() => onFilter(key)}>
            {label}
          </PocketButton>
        ))}
      </nav>
      {accountName && (
        <PocketButton variant="ghost" className="ap-inbox-choice" data-testid="phone-clear-account"
          aria-label={"取消账号筛选：" + accountName} onClick={() => onFilter("social")}>
          <span className="truncate">{accountName}</span><X size={13} aria-hidden />
        </PocketButton>
      )}
    </>
  );
}

function threadLabel(thread: AssistantPhoneThread, live: string, name: string) {
  if (live) return live;
  if (thread.takenOver || thread.status === "taken_over") return "已接管";
  if (thread.status === "pending_approval") return "等你确认";
  if (thread.status === "replied") return name + "已回复";
  return "待回复";
}

interface InboxProps extends EmptySources {
  rows: InboxRow[];
  filter: InboxFilter;
  name: string;
  onRead: (threadId: string) => void;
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
  const traces = props.traces ?? [];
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
      <ul className="ap-thread-list" aria-label="消息与动态">
        {props.rows.map((row) => {
          const entry = describe(row, props);
          return (
            <li key={row.key}>
              <PocketButton variant="ghost" className={"ap-row" + (entry.live ? " is-live-target" : "")}
                data-testid={entry.id} onClick={entry.onClick}>
                <span className="ap-row-avatar-wrap">
                  {entry.avatar ? (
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
