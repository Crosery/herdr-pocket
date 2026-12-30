import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ChevronRight, MessageCircle, Send, UserRound, Users, UsersRound } from "lucide-react";
import {
  PHONE_TEAM_TEXT_LIMIT, PROJECT_BOT_LIMITS, phoneTeamIdentity, samePhoneTeamIdentity,
  type PhoneTeamCommand, type PhoneTeamContact, type PhoneTeamPage,
} from "@herdr-pocket/protocol";
import { createBotRoomMessageRequestId } from "../lib/botRoomGuards";
import { useImeKeyGuard } from "../lib/composerKeys";
import { teamFailure, type PhoneTeamClient } from "../lib/phoneTeamClient";
import { mergeTeamPages, teamKey } from "../lib/phoneTeamState";
import { formatTeaClock } from "../lib/teaHouse";
import { usePhoneReading } from "../lib/usePhoneReading";
import { PocketButton, PocketCheckbox, PocketIconButton, PocketInput } from "./PocketUI";
import { RadioDispatch } from "./RadioDispatch";
import "../styles/phone-team.css";

interface TeamProps {
  team: PhoneTeamClient;
  roomId: string | null;
  onOpenRoom: (roomId: string) => void;
  onBack?: () => void;
}

function ContactAvatar({ src, group }: { src?: string; group?: boolean }) {
  return (
    <span className="phone-team-avatar" aria-hidden>
      {src ? <img src={src} alt="" /> : group ? <Users size={18} /> : <UserRound size={17} />}
    </span>
  );
}

function entryId(peer: PhoneTeamContact) { return JSON.stringify(phoneTeamIdentity(peer)); }

function TeamDirectory({ team, onOpenRoom }: TeamProps) {
  const [creating, setCreating] = useState(false);
  const [picked, setPicked] = useState<string[]>([]);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const alive = useRef(false);
  const attempt = useRef<{ signature: string; requestId: string } | null>(null);
  useLayoutEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const groups = team.rooms.filter(r => r.kind === "group");
  const selected = team.contacts.filter(member => picked.includes(entryId(member)));
  const toggle = (id: string) => setPicked(old => old.includes(id) ? old.filter(k => k !== id) : [...old, id]);
  const open = async (input: PhoneTeamCommand) => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const { room } = await team.command(input);
      if (alive.current && team.currentOwner()) onOpenRoom(room.roomId);
    } catch (e) {
      if (alive.current && team.currentOwner()) setError(teamFailure(e));
    } finally {
      if (alive.current) setBusy(false);
    }
  };
  const create = () => {
    const members = selected.map(phoneTeamIdentity);
    const signature = JSON.stringify([name, members]);
    if (attempt.current?.signature !== signature) attempt.current = { signature, requestId: createBotRoomMessageRequestId("internal-group") };
    void open({ action: "group", name: name.trim(), members, requestId: attempt.current.requestId });
  };

  return (
    <section className="phone-team rd-panel" data-testid="phone-team-directory" aria-label="内部通讯录">
      {team.error ? (
        <div className="phone-team-status" role="status">
          {team.error}
          <PocketButton size="sm" variant="ghost" onClick={() => void team.refresh()}>重新同步</PocketButton>
        </div>
      ) : team.loading ? (
        <div className="phone-team-status" role="status">正在读取通讯录…</div>
      ) : !team.contacts.length && !groups.length ? (
        <div className="phone-team-status">
          <UsersRound size={22} aria-hidden />
          <strong>还没有其他助理</strong>
          <small>创建专项助理后，双方会自动成为联系人。</small>
        </div>
      ) : (
        <>
          <div className="phone-team-caption">
            <strong>{creating ? "选择群成员" : "我的联系人"}</strong>
            {creating ? (
              <PocketButton variant="ghost" size="sm" disabled={busy} data-testid="phone-team-group-cancel"
                onClick={() => { setCreating(false); setPicked([]); setName(""); setError(""); }}>取消</PocketButton>
            ) : team.self.id === "main" && team.contacts.length >= 2 ? (
              <PocketButton variant="ghost" size="sm" disabled={busy} data-testid="phone-team-new-group"
                onClick={() => { setCreating(true); setError(""); }}>
                <Users size={14} aria-hidden />发起群聊
              </PocketButton>
            ) : <small>{team.contacts.length} 位</small>}
          </div>
          {creating && (
            <div className="phone-team-name">
              <PocketInput aria-label="群聊名称" placeholder="群聊名称" value={name} maxLength={PROJECT_BOT_LIMITS.maxNameChars}
                data-testid="phone-team-group-name" disabled={busy} onChange={e => setName(e.target.value)} />
            </div>
          )}
          <div className="phone-team-list">
            {team.contacts.map(peer => {
              const id = entryId(peer);
              const checked = picked.includes(id);
              const label = team.displayName(peer);
              return (
                <div key={id} className={creating ? "phone-team-choice" : "phone-team-line"}>
                  <PocketButton className="phone-team-row" variant="ghost" disabled={busy} data-testid={"phone-team-contact-" + peer.id}
                    aria-pressed={creating ? checked : undefined}
                    onClick={() => creating ? toggle(id) : void open({ action: "direct", peer: phoneTeamIdentity(peer) })}>
                    <ContactAvatar src={team.avatar(peer)} />
                    <span className="phone-team-meta">
                      <strong className="truncate" title={label}>{label}</strong>
                      <small className="truncate">{peer.id === "main" ? "主助理" : !peer.enabled ? "已停用" : peer.specialty || "专项助理"}</small>
                    </span>
                    {!creating && <ChevronRight size={15} aria-hidden />}
                  </PocketButton>
                  {creating && <PocketCheckbox checked={checked} disabled={busy} ariaLabel={"选择" + label} onCheckedChange={() => toggle(id)} />}
                </div>
              );
            })}
            {!creating && groups.length > 0 && <strong className="rd-manifest">内部群聊</strong>}
            {!creating && groups.map(room => (
              <PocketButton key={room.roomId} className="phone-team-row" variant="ghost" disabled={busy}
                data-testid="phone-team-group-row" onClick={() => onOpenRoom(room.roomId)}>
                <ContactAvatar group />
                <span className="phone-team-meta">
                  <strong className="truncate">{room.name}</strong>
                  <small className="truncate">{room.members.length} 位成员</small>
                </span>
                <ChevronRight size={15} aria-hidden />
              </PocketButton>
            ))}
          </div>
          {error && <p className="phone-team-error" role="alert">{error}</p>}
          {creating && (
            <div className="phone-team-actions">
              <small>已选 {selected.length} 位，至少选 2 位</small>
              <PocketButton size="sm" data-testid="phone-team-group-confirm" disabled={busy || !name.trim() || selected.length < 2}
                onClick={create}>创建群聊</PocketButton>
            </div>
          )}
        </>
      )}
    </section>
  );
}

function TeamThread({ team, roomId, onBack }: TeamProps & { roomId: string }) {
  const key = teamKey(team.scope, team.self, roomId);
  const [draft, setDraft] = useState(() => team.drafts.read(key)?.text ?? "");
  const [page, setPage] = useState<PhoneTeamPage>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [more, setMore] = useState(false);
  const [retry, setRetry] = useState(0);
  const ime = useImeKeyGuard();
  const alive = useRef(false);
  const scroll = useRef<HTMLDivElement>(null);
  const item = team.rooms.find(r => r.roomId === roomId);
  const room = item ?? page?.room;
  const count = page?.room.sequence ?? 0;
  const { pending, latest } = usePhoneReading(scroll, page ? key : null, count);
  useLayoutEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => {
    let gone = false;
    if (!item) return;
    setError("");
    void team.page(roomId).then(data => {
      if (!gone) setPage(prev => mergeTeamPages(prev, data));
    }).catch(e => { if (!gone) setError(teamFailure(e)); });
    return () => { gone = true; };
  }, [team.page, roomId, item?.sequence, retry]);

  useEffect(() => {
    const el = scroll.current;
    if (!el || !count || !item?.unread || pending) return;
    let attempted = false;
    const mark = () => {
      if (attempted || document.hidden || !el.clientHeight || el.scrollHeight - el.scrollTop - el.clientHeight >
        parseFloat(getComputedStyle(el).fontSize) * 1.5) return;
      attempted = true;
      void team.command({ action: "read", roomId, through: count }).then(result => {
        if (alive.current) setPage(prev => mergeTeamPages(prev, result));
      }).catch(e => { if (alive.current) setError(teamFailure(e)); });
    };
    mark();
    el.addEventListener("scroll", mark, { passive: true });
    document.addEventListener("visibilitychange", mark);
    return () => { el.removeEventListener("scroll", mark); document.removeEventListener("visibilitychange", mark); };
  }, [count, pending, item?.unread, roomId, team.command, retry]);

  const older = async () => {
    if (more || !page?.before) return;
    setMore(true);
    try {
      const data = await team.page(roomId, page.before);
      if (alive.current) setPage(prev => mergeTeamPages(prev, data));
    } catch (e) { if (alive.current) setError(teamFailure(e)); }
    finally { if (alive.current) setMore(false); }
  };

  const send = async () => {
    const value = team.drafts.read(key);
    if (!value?.text.trim() || busy || !item) return;
    setBusy(true);
    setError("");
    try {
      const data = await team.command({ action: "takeover", roomId, text: value.text, requestId: value.requestId });
      const confirmed = team.drafts.confirm(key, value);
      if (!alive.current) return;
      if (confirmed) setDraft("");
      setPage(prev => mergeTeamPages(prev, data));
      latest();
    } catch (e) { if (alive.current) setError(teamFailure(e)); }
    finally { if (alive.current) setBusy(false); }
  };

  const peer = room?.kind === "dm" ? room.members.find(member => !samePhoneTeamIdentity(member, team.self)) : undefined;
  const avatar = peer && team.avatar(peer);
  const group = room?.kind === "group";
  const blocked = busy || !draft.trim() || !page || !item;
  return (
    <section className="phone-team rd-panel rd-conversation" data-testid="phone-team-thread" aria-label="助理内部会话">
      {room && (
        <header className="ap-thread-head">
          <div className="ap-thread-avatar-mini" aria-hidden>
            {avatar ? <img src={avatar} alt="" className="ap-thread-avatar-img" /> : group ? <Users size={16} /> : <MessageCircle size={16} />}
          </div>
          <div className="ap-thread-head-info">
            <strong className="ap-thread-name truncate">{room.name}</strong>
            <span className="ap-thread-sub truncate">{group ? "内部群聊 · " + room.members.length + " 位成员" : "助理私聊"}</span>
          </div>
        </header>
      )}
      {!item && !team.loading ? (
        <div className="phone-team-status" role="status">
          {team.error || "当前手机无此会话"}
          {onBack && <PocketButton size="sm" variant="ghost" onClick={onBack}>返回</PocketButton>}
        </div>
      ) : (
        <>
          <div className="ap-messages" ref={scroll} data-testid="phone-team-messages">
            {page?.before && <PocketButton size="sm" variant="ghost" disabled={more} onClick={older}>查看更早消息</PocketButton>}
            {!page && !error && <div role="status" className="phone-team-status">正在读取消息…</div>}
            {page && !page.messages.length && <div className="phone-team-status"><MessageCircle size={21} aria-hidden />还没有消息</div>}
            {page?.messages.map((m, index) => {
              const outgoing = samePhoneTeamIdentity(team.self, m.sender);
              const takeover = m.origin === "owner_takeover";
              const active = item?.members.some(member => samePhoneTeamIdentity(member, m.sender));
              const sender = team.displayName(m.sender) + (active ? "" : "（已移除）");
              const prev = page.messages[index - 1];
              const reply = m.replyTo && m.replyTo !== prev?.id ? page.messages.find(ref => ref.id === m.replyTo) : undefined;
              return (
                <RadioDispatch key={m.id}
                  side={!outgoing ? "external" : takeover ? "owner_takeover" : "assistant"}
                  avatar={active ? team.avatar(m.sender) : undefined} name={sender}
                  tag={!outgoing && takeover ? "机主代发" : undefined}
                  time={formatTeaClock(m.createdAt)} continuation={false}>
                  {reply && <small className="phone-team-quote truncate">回复：{reply.text}</small>}
                  <div className="ap-bubble" data-direction={outgoing ? "outgoing" : "incoming"}>{m.text}</div>
                </RadioDispatch>
              );
            })}
          </div>
          {pending > 0 && <PocketButton size="sm" onClick={latest}>下方 {pending} 条新消息</PocketButton>}
          {error && <div className="phone-team-error" role="alert">{error}
            <PocketButton size="sm" variant="ghost" onClick={() => setRetry(n => n + 1)}>刷新</PocketButton>
          </div>}
          <footer className="ap-composer">
            <small className="truncate">{team.demo ? "本地演示 · " : ""}代{team.name}发言 · 仅限内部</small>
            <div className="ap-composer-row">
              <PocketInput value={draft} maxLength={PHONE_TEAM_TEXT_LIMIT} aria-label={"替" + team.name + "代发内部消息"}
                placeholder="输入内部消息…" data-testid="phone-team-input" {...ime.compositionProps} onBlur={ime.onBlur}
                onChange={e => { team.drafts.change(key, e.target.value); setDraft(e.target.value); }}
                onKeyDown={e => {
                  if (e.key === "Enter" && !e.repeat && !e.shiftKey && !ime.isBlocked(e)) {
                    e.preventDefault();
                    if (!blocked) void send();
                  }
                }} />
              <PocketIconButton size="sm" className="ap-send-btn" disabled={blocked} data-testid="phone-team-send"
                aria-label="代发内部消息" onMouseDown={e => e.preventDefault()} onClick={() => void send()}>
                <Send size={15} aria-hidden />
              </PocketIconButton>
            </div>
          </footer>
        </>
      )}
    </section>
  );
}

/** The shared phone header owns back navigation; only the nested group form has its own cancel action. */
export function PhoneTeamPane(props: TeamProps) {
  return props.roomId === null ? <TeamDirectory key={props.team.scope} {...props} />
    : <TeamThread key={JSON.stringify([props.team.scope, props.roomId])} {...props} roomId={props.roomId} />;
}
