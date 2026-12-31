import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  ArrowLeft,
  ChevronRight,
  Contact,
  KeyRound,
  Handshake,
  Pin,
  Ticket,
  NotebookTabs,
  Plus,
  QrCode,
  ScanLine,
  Send,
  UserPlus,
  Users,
  X,
} from "lucide-react";
import {
  formatTeaVaultSummary,
  TEA_MAX_GROUP_MEMBERS,
  type TeaPeerView,
  type TeaRoomSummary,
} from "@herdr-pocket/protocol";
import {
  acquirePhoneRoom,
  createTeaGroup,
  ensureTeaHouseStarted,
  formatTeaClock,
  leaveTeaRoom,
  removeTeaPeer,
  resolveTeaAnimatedAvatarSrc,
  resolveTeaAvatarSrc,
  resolveTeaSelfAvatarSrc,
  resolveTeaSelfName,

  sendTeaMessage,
  teaHouseStore,
} from "../lib/teaHouse";
import {
  openTeaInviteModal,
  previewTeaInviteLink,
  setTeaE2eeModalOpen,
  triggerDemoIncomingTeaInvite,
} from "./phonePartnerSheets";
import { assistantPhoneStore, updateAssistantPhoneDraft } from "../lib/assistantPhoneState";
import { backInPhone, openPartnerPage, openPhone, phoneNavigationStore } from "../lib/phoneNavigation";
import { useImeKeyGuard } from "../lib/composerKeys";
import { usePhoneReading } from "../lib/usePhoneReading";
import { settingsStore } from "../lib/store";
import { continuesPartner, RadioDispatch } from "./RadioDispatch";
import { TeaAccountEditor } from "./TeaHouseSurface";
import { PartnerPhoneBumpStage } from "./PartnerPhoneBumpStage";
import { PocketButton, PocketCheckbox, PocketIconButton, PocketInput, useToast } from "./PocketUI";

import "../styles/phone-contacts.css";

const matches = (p: TeaPeerView, q: string) =>
  [p.displayName, p.statusText, p.bio, ...(p.specialties ?? [])]
    .join(" ")
    .toLowerCase()
    .includes(q.trim().toLowerCase());
const openRoom = (id: string, from: "partners" | "messages" = "partners") =>
  openPartnerPage({ kind: "room", id, from });
const errorText = (e: unknown) => (e instanceof Error ? e.message : "未完成，请重试");

function PageBar({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="ap-page-head">
      <PocketIconButton
        size="sm"
        aria-label="返回"
        data-testid="phone-partner-back"
        onClick={() => {
          if (!backInPhone()) openPhone("messages");
        }}
      >
        <ArrowLeft size={16} />
      </PocketIconButton>
      <strong className="truncate">{title}</strong>
      {children}
    </div>
  );
}

function PartnerGroups({ query }: { query: string }) {
  const state = teaHouseStore.use((s) => s);
  if (state.vaultLocked || !state.ready) return null;
  const term = query.trim().toLowerCase();
  const rooms = state.rooms
    .filter((room) => room.kind === "group" && room.title.toLowerCase().includes(term))
    .sort((a, b) => b.updatedAt - a.updatedAt);
  if (!rooms.length) return <p className="ap-note">{term ? "没有匹配的结果" : "从右上角发起群聊。"}</p>;
  return (
    <>
      {rooms.map((room) => {
        const last = state.messagesByRoom[room.id]?.at(-1);
        const unread = state.unreadByRoom[room.id] ?? 0;
        return (
          <PocketButton variant="ghost"
            className="ap-line rd-room"
            type="button"
            data-testid="phone-group-row"
            key={room.id}
            onClick={() => openRoom(room.id, "partners")}
          >
            <span className="ap-face">
              <Users size={19} />
              <Contact size={14} aria-hidden="true" />
            </span>
            <span className="ap-line-copy">
              <strong className="truncate">{room.title}</strong>
              <small className="truncate">
                伙伴群 ·{" "}
                {last ? (last.verified && !last.decryptError ? last.text : "消息待核验") : "还没聊过"}
              </small>
            </span>
            {unread > 0 ? (
              <span className="ap-unread-pill" aria-label={unread + " 条未读"}>
                {unread}
              </span>
            ) : (
              last && <small>{formatTeaClock(last.createdAt)}</small>
            )}
          </PocketButton>
        );
      })}
    </>
  );
}

function PartnerRoom({ room }: { room: TeaRoomSummary }) {
  const state = teaHouseStore.use((s) => s);
  const owner = state.identity!;
  const server = settingsStore.use((s) => s.server);
  const key = JSON.stringify(["partners", server, owner.identityId, room.id]);
  const draft = assistantPhoneStore.use((s) => s.draftsByKey[key] ?? "");
  const messages = state.messagesByRoom[room.id] ?? [];
  const [members, showMembers] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const ime = useImeKeyGuard();
  const toast = useToast();
  const view = useRef<HTMLDivElement>(null);
  const { pending, latest } = usePhoneReading(view, key, messages.length);
  const covered = members || state.inviteModalOpen || state.e2eeModalOpen || Boolean(state.confirmInvite);
  useEffect(() => {
    if (covered) return;
    let release: (() => void) | undefined;
    const visible = () => {
      if (document.visibilityState === "visible" && document.hasFocus() && view.current?.getClientRects().length) {
        release ??= acquirePhoneRoom(room.id);
      } else {
        release?.();
        release = undefined;
      }
    };
    visible();
    document.addEventListener("visibilitychange", visible);
    window.addEventListener("focus", visible);
    window.addEventListener("blur", visible);
    return () => {
      document.removeEventListener("visibilitychange", visible);
      window.removeEventListener("focus", visible);
      window.removeEventListener("blur", visible);
      release?.();
    };
  }, [room.id, covered]);
  const send = async () => {
    if (!draft.trim() || busy || ime.gateRef.current.composing) return;
    setBusy(true);
    try {
      await sendTeaMessage(room.id, draft.trim());
      if (assistantPhoneStore.get().draftsByKey[key] === draft) updateAssistantPhoneDraft(key, "");
      latest();
    } catch (e) {
      toast(errorText(e), true);
    } finally {
      setBusy(false);
    }
  };
  const group = room.kind === "group";
  return (
    <section className="ap-page rd-panel rd-conversation rd-private" data-testid="phone-partner-room">
      <PageBar title={room.title}>
        {group && (
          <PocketIconButton size="sm" aria-label="群成员" onClick={() => showMembers(!members)}>
            <Users size={16} />
          </PocketIconButton>
        )}
      </PageBar>
      <small className="ap-address truncate">
        {resolveTeaSelfName(owner)} → {group ? "伙伴群" : "好友"} · {room.title}
      </small>
      {members ? (
        <div className="ap-page-scroll">
          <PocketButton size="sm" onClick={() => showMembers(false)}>
            回到聊天
          </PocketButton>
          <div className="rd-manifest"><Users size={16}/>群成员 · {room.members.filter(m => m.leftAt == null).length}</div>
          {room.members
            .filter((m) => m.leftAt == null)
            .map((m) => (
              <div key={m.identityId} className="ap-line">
                <img className="ap-face" alt="" src={resolveTeaAvatarSrc(m.avatarId)} />
                <strong className="truncate">{m.displayName}</strong>
              </div>
            ))}
          <PocketButton
            size="sm"
            className="rd-group-pass"
            onClick={() => void openTeaInviteModal("group", room.id).catch((e) => toast(errorText(e), true))}
          >
            <Ticket size={17}/>邀请入群
          </PocketButton>
          <PocketButton
            size="sm"
            variant="ghost"
            onClick={() =>
              confirm
                ? void leaveTeaRoom(room.id)
                    .then(backInPhone)
                    .catch((e) => toast(errorText(e), true))
                : setConfirm(true)
            }
          >
            {confirm ? "确认退出此群" : "退出群聊"}
          </PocketButton>
          {confirm && (
            <PocketButton size="sm" variant="ghost" onClick={() => setConfirm(false)}>
              取消
            </PocketButton>
          )}
        </div>
      ) : (
        <>
          <div ref={view} className="ap-messages">
            {!messages.length && <p className="ap-note">打个招呼吧。这段对话只留在伙伴里。</p>}
            {messages.map((m, index) => {
              const valid = m.verified && !m.decryptError;
              const mine = valid && m.senderIdentityId === owner.identityId;
              return (
                <RadioDispatch
                  key={m.msgId}
                  side={mine ? "assistant" : "external"}
                  avatar={valid ? mine ? resolveTeaSelfAvatarSrc() : resolveTeaAvatarSrc(m.senderAvatarId) : undefined}
                  name={valid ? m.senderDisplayName : "未知发件人"}
                  time={formatTeaClock(m.createdAt)}
                  receipt={!valid ? "unverified" : mine ? "verified" : undefined}
                  continuation={continuesPartner(messages[index - 1], m)}
                >
                  <div className="ap-bubble">{valid ? m.text : "无法核验此消息"}</div>
                </RadioDispatch>
              );
            })}
          </div>
          {pending > 0 && (
            <PocketButton size="sm" onClick={latest}>
              下方 {pending} 条新消息
            </PocketButton>
          )}
          <div className="ap-composer">
            <div className="ap-composer-row">
              <PocketInput
                data-testid="phone-partner-input"
                value={draft}
                aria-label={"发给" + room.title}
                placeholder="写一条消息…"
                {...ime.compositionProps}
                onBlur={ime.onBlur}
                onChange={(e) => updateAssistantPhoneDraft(key, e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey && !e.repeat && !ime.isBlocked(e)) {
                    e.preventDefault();
                    void send();
                  }
                }}
              />
              <PocketIconButton
                size="sm"
                data-testid="phone-partner-send"
                aria-label="发送给伙伴"
                disabled={!draft.trim() || busy}
                onClick={() => void send()}
              >
                <Send size={16} />
              </PocketIconButton>
            </div>
          </div>
        </>
      )}
    </section>
  );
}

function AddPartner() {
  const [incoming, setIncoming] = useState(false);
  const self = teaHouseStore.use(s => s.identity);
  const activeInvite = teaHouseStore.use(s => s.activeInvite);
  const peers = teaHouseStore.use(s => s.peers);
  const [value, setValue] = useState("");
  const [bumpTrigger, setBumpTrigger] = useState<string | number | null>(null);
  const prevPeerCountRef = useRef(peers.length);
  const file = useRef<HTMLInputElement>(null);
  const toast = useToast();
  const demo = teaHouseStore.use((s) => s.isDemoMode);
  const [busy, setBusy] = useState(false);
  const latestPeer = peers.length > 0 ? peers[peers.length - 1] : undefined;
  useEffect(() => {
    if (peers.length > prevPeerCountRef.current) {
      setBumpTrigger(`peer:${peers.length}:${Date.now()}`);
    }
    prevPeerCountRef.current = peers.length;
  }, [peers.length]);
  const run = async (action: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true);
    try {
      await action();
    } catch (e) {
      toast(errorText(e), true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="ap-page rd-panel ap-partner-create">
      <PageBar title="添加伙伴" />
      <nav className="ap-inbox-filter" aria-label="添加方式">
        <PocketButton variant="ghost" aria-pressed={!incoming}
          onClick={() => setIncoming(false)}>邀请对方</PocketButton>
        <PocketButton variant="ghost" aria-pressed={incoming} data-testid="phone-receive-invite"
          onClick={() => setIncoming(true)}>收到邀请</PocketButton>
      </nav>
      <div className="ap-page-scroll">
        {!incoming ? (
          <div className="ap-card-owner">
            <PartnerPhoneBumpStage
              selfName={resolveTeaSelfName(self)}
              selfAvatarSrc={resolveTeaSelfAvatarSrc()}
              peerName={latestPeer?.displayName}
              peerAvatarSrc={latestPeer ? resolveTeaAvatarSrc(latestPeer.avatarId) : undefined}
              hasInvite={Boolean(activeInvite)}
              triggerKey={bumpTrigger}
              compact
            />
            <small>贴近或发送链接，对方会收到你的伙伴名片</small>
            <PocketButton variant="primary" type="button" data-testid="phone-new-invite"
              disabled={busy} onClick={() => {
                setBumpTrigger(`issue:${Date.now()}`);
                void run(() => openTeaInviteModal("dm"));
              }}>
              <QrCode size={16} />{busy ? "生成中…" : "出示二维码或复制链接"}
            </PocketButton>
          </div>
        ) : (
          <div className="ap-incoming-form">
        <PocketInput
          aria-label="伙伴邀请链接"
          placeholder="粘贴邀请链接"
          value={value}
          onChange={(e) => setValue(e.target.value)}
        />
        <div className="ap-button-pair">
          <PocketButton
            size="sm"
            disabled={busy || !value.trim()}
            onClick={() => void run(() => previewTeaInviteLink(value.trim()))}
          >
            <QrCode size={14} />
            核对名片
          </PocketButton>
          <PocketButton size="sm" variant="ghost" disabled={busy} onClick={() => file.current?.click()}>
            <ScanLine size={14} />
            识别图片
          </PocketButton>
        </div>
        <input
          ref={file}
          hidden
          type="file"
          accept="image/*"
          onChange={(e) => {
            const selected = e.target.files?.[0];
            e.target.value = "";
            if (selected)
              void run(async () => {
                const { decodeQrImageFile } = await import("./H5QrScannerModal");
                const link = await decodeQrImageFile(selected);
                if (!link) throw new Error("未识别到邀请码");
                await previewTeaInviteLink(link);
              });
          }}
        />
          </div>
        )}
        {demo && (
          <PocketButton
            size="sm"
            variant="ghost"
            data-testid="phone-demo-invite"
            onClick={() => void run(triggerDemoIncomingTeaInvite)}
          >
            体验收到邀请
          </PocketButton>
        )}
      </div>
    </section>
  );
}

function GroupBuilder({ peers }: { peers: TeaPeerView[] }) {
  const [ids, select] = useState<string[]>([]);
  const [title, name] = useState("");
  const [query, search] = useState("");
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  const full = ids.length + 1 >= TEA_MAX_GROUP_MEMBERS;
  const create = async () => {
    if (busy || !title.trim() || !ids.length) return;
    setBusy(true);
    const page = phoneNavigationStore.get().page;
    try {
      const room = await createTeaGroup(title.trim(), ids, false);
      if (assistantPhoneStore.get().open && phoneNavigationStore.get().page === page) openRoom(room.id);
    } catch (e) {
      toast(errorText(e), true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="ap-page rd-panel">
      <PageBar title={"发起群聊 · " + (ids.length + 1) + "/" + TEA_MAX_GROUP_MEMBERS} />
      <div className="ap-page-scroll">
        <PocketInput
          aria-label="群聊名称"
          placeholder="群聊名称"
          value={title}
          onChange={(e) => name(e.target.value)}
        />
        <div className="ap-picked">
          {ids.map((id) => {
            const peer = peers.find((p) => p.peerIdentityId === id);
            return (
              <PocketButton variant="ghost"
                type="button"
                key={id}
                aria-label={"移除" + peer?.displayName}
                onClick={() => select(ids.filter((v) => v !== id))}
              >
                <img src={resolveTeaAvatarSrc(peer?.avatarId)} alt="" />
                <X size={12} />
              </PocketButton>
            );
          })}
        </div>
        <PocketInput
          aria-label="查找群成员"
          placeholder="搜索好友"
          value={query}
          onChange={(e) => search(e.target.value)}
        />
        {peers
          .filter((p) => matches(p, query))
          .map((p) => {
            const id = p.peerIdentityId,
              checked = ids.includes(id);
            return (
              <div key={id} className="ap-line">
                <img className="ap-face" alt="" src={resolveTeaAvatarSrc(p.avatarId)} />
                <strong className="truncate">{p.displayName}</strong>
                <PocketCheckbox
                  ariaLabel={p.displayName}
                  checked={checked}
                  disabled={!checked && full}
                  onCheckedChange={(next) => select(next ? [...ids, id] : ids.filter((v) => v !== id))}
                />
              </div>
            );
          })}
        {!peers.length && <p className="ap-note">先添加一位伙伴，再邀请入群。</p>}
      </div>
      <PocketButton
        size="sm"
        data-testid="phone-create-group"
        disabled={busy || !title.trim() || !ids.length}
        onClick={() => void create()}
      >
        创建群聊
      </PocketButton>
    </section>
  );
}

export function AssistantPhonePartnerTab() {
  const state = teaHouseStore.use((s) => s);
  const page = phoneNavigationStore.use((s) => s.page);
  const [query, setQuery] = useState("");
  const [groups, setGroups] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const toast = useToast();
  useEffect(() => {
    setConfirm(false);
  }, [page]);
  const connect = () =>
    void ensureTeaHouseStarted().catch((error) => {
      // A locked vault already has a dedicated waiting card. Keep unrelated failures visible.
      const snapshot = teaHouseStore.get();
      if (snapshot.vaultLocked && snapshot.error === errorText(error)) return;
      toast(errorText(error), true);
    });
  useEffect(connect, []);
  if (state.vaultLocked) {
    const summary = formatTeaVaultSummary(state.vaultMeta);
    return (
      <section className="ap-page rd-panel">
        <PageBar title="同步伙伴" />
        <div className="ap-page-scroll">
          <div
            className="ap-ticket"
            data-testid="tea-sync-waiting-card"
            data-sync-mode={summary.isEmptyShell ? "empty-shell" : "has-data"}
          >
            <KeyRound size={22} />
            <strong>正在自动同步加密钥匙…</strong>
            <small data-testid="tea-vault-meta-summary">
              {summary.deviceLabel
                ? "打开已登录的「" + summary.deviceLabel + "」即可自动完成同步，无需手动操作。"
                : "打开任意一台已登录的设备即可自动完成同步。"}
            </small>
            {!summary.isEmptyShell && <small>{summary.summaryLine}</small>}
            <PocketButton
              size="sm"
              variant="soft"
              data-testid="tea-open-sync-settings-btn"
              onClick={() => setTeaE2eeModalOpen(true)}
            >
              同步与安全设置
            </PocketButton>
          </div>
        </div>
      </section>
    );
  }
  if (!state.ready || !state.identity)
    return (
      <div className="ap-page rd-panel">
        {page && <PageBar title="我的伙伴" />}
        <p className="ap-note">{state.error || "正在连接伙伴…"}</p>
        {state.error && <PocketButton onClick={connect}>重新连接</PocketButton>}
      </div>
    );
  const peers = state.peers.filter((p) => p.peerIdentityId !== state.identity!.identityId);
  const missing = (
    <div className="ap-page rd-panel">
      <PageBar title="我的伙伴" />
      <p className="ap-note">这段关系或会话已不可用。</p>
    </div>
  );
  if (page?.kind === "room") {
    const room = state.rooms.find((r) => r.id === page.id);
    return room ? <PartnerRoom key={room.id} room={room} /> : missing;
  }
  if (page?.kind === "self")
    return (
      <section className="ap-page rd-panel">
        <PageBar title="我的名片" />
        <div className="ap-page-scroll">
          <TeaAccountEditor identity={state.identity} onDone={backInPhone} />
        </div>
      </section>
    );
  if (page?.kind === "add") return <AddPartner />;
  if (page?.kind === "group") return <GroupBuilder peers={peers} />;
  if (page?.kind === "profile") {
    const peer = peers.find((p) => p.peerIdentityId === page.id);
    if (!peer) return missing;
    const dm = state.rooms.find(
      (r) => r.kind === "dm" && r.members.some((m) => m.identityId === page.id && m.leftAt == null),
    );
    const groupsTogether = state.rooms.filter(r => r.kind === "group" &&
      [state.identity!.identityId, page.id].every(id => r.members.some(m => m.identityId === id && m.leftAt == null)));
    return (
      <section className="ap-page rd-panel" data-testid="phone-peer-profile">
        <PageBar title="伙伴名片" />
        <div className="ap-page-scroll">
          <div className="rd-profile-pass">
            <div className="rd-portrait"><img src={resolveTeaAnimatedAvatarSrc(peer.avatarId)} alt="" /></div>
            <div className="rd-person">
              <span><Handshake size={13}/>好友</span>
              <strong>{peer.displayName}</strong>
              <small>{peer.statusText || "尚未填写签名"}</small>
            </div>
          </div>
          <PocketButton data-testid="phone-peer-message" size="sm" disabled={!dm} onClick={() => dm && openRoom(dm.id)}>
            <Send size={14} />
            发消息
          </PocketButton>
          <div className="ap-picked rd-specialties">
            {peer.specialties?.map((t) => (
              <span key={t}>{t}</span>
            ))}
          </div>
          {peer.bio && <blockquote className="rd-bio">{peer.bio}</blockquote>}
          {groupsTogether.length > 0 && (
            <div className="rd-common">
              <div className="rd-manifest"><Users size={14}/>共同群聊 · {groupsTogether.length}</div>
              {groupsTogether.map(r => <PocketButton key={r.id} variant="ghost" size="sm" onClick={() => openRoom(r.id)}>
                <span className="truncate">{r.title}</span><ChevronRight size={14}/>
              </PocketButton>)}
            </div>
          )}
          <PocketButton
            size="sm"
            variant="ghost"
            onClick={() =>
              confirm
                ? void removeTeaPeer(page.id)
                    .then(backInPhone)
                    .catch((e) => toast(errorText(e), true))
                : setConfirm(true)
            }
          >
            {confirm ? "确认移除好友" : "移除好友"}
          </PocketButton>
          {confirm && (
            <PocketButton size="sm" variant="ghost" onClick={() => setConfirm(false)}>
              取消
            </PocketButton>
          )}
        </div>
      </section>
    );
  }
  const visiblePeers = groups ? [] : peers.filter((p) => matches(p, query))
    .sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)));
  const profile = (p: TeaPeerView) => openPartnerPage({ kind: "profile", id: p.peerIdentityId });
  return (
    <section className="ap-page rd-panel ap-directory" data-testid="assistant-phone-partners">
      <div className="ap-page-head">
        <NotebookTabs size={16}/><strong>我的伙伴</strong>
        <PocketIconButton size="sm" aria-label="设备与同步" onClick={() => setTeaE2eeModalOpen(true)}>
          <KeyRound size={15} />
        </PocketIconButton>
        <PocketIconButton
          size="sm"
          aria-label="发起群聊"
          data-testid="phone-new-group"
          onClick={() => openPartnerPage({ kind: "group" })}
        >
          <Users size={16} />
        </PocketIconButton>
        <PocketIconButton
          size="sm"
          aria-label="添加伙伴"
          data-testid="phone-add-partner"
          onClick={() => openPartnerPage({ kind: "add" })}
        >
          <Plus size={17} />
        </PocketIconButton>
      </div>
      <div className="ap-page-scroll">
        <PocketButton variant="ghost"
          className="ap-line ap-directory-self"
          type="button"
          data-testid="phone-self-card"
          onClick={() => openPartnerPage({ kind: "self" })}
        >
          <img className="ap-face" src={resolveTeaSelfAvatarSrc()} alt="" />
          <span className="ap-line-copy">
            <strong className="truncate">{resolveTeaSelfName(state.identity)}</strong>
            <small>我的伙伴名片</small>
          </span>
          <ChevronRight size={15} />
        </PocketButton>
        <PocketInput
          aria-label="搜索伙伴"
          value={query}
          placeholder="查找伙伴或群聊"
          onChange={(e) => setQuery(e.target.value)}
        />
        <div className="ap-button-pair ap-directory-view">
          {[false, true].map((g) => (
            <PocketButton size="sm" variant="ghost" key={String(g)} aria-pressed={groups === g} onClick={() => setGroups(g)}>
              {g ? "群聊" : "好友"}
            </PocketButton>
          ))}
        </div>
        {groups ? (
          <PartnerGroups query={query} />
        ) : (
          visiblePeers.map((p) => (
            <PocketButton variant="ghost"
              type="button"
              className="ap-line"
              data-testid="phone-contact-row"
              key={p.peerIdentityId}
              onClick={() => profile(p)}
            >
              <img src={resolveTeaAvatarSrc(p.avatarId)} className="ap-face" alt="" />
              <span className="ap-line-copy">
                <strong className="truncate">{p.displayName}</strong>
                <small className="truncate">{p.statusText || p.specialties?.join(" · ") || "伙伴"}</small>
              </span>
              {p.pinned && <Pin size={13} aria-label="已置顶" />}
              <ChevronRight size={14} />
            </PocketButton>
          ))
        )}
        {!groups && !query.trim() && !peers.length && (
          <div className="ap-ticket rd-pass" data-testid="tea-welcome-empty">
            <Handshake size={26} aria-hidden/>
            <strong data-testid="tea-rail-empty-hint">暂无好友会话</strong>
            <small>点一下「邀请好友」发个链接，对方确认后就能聊天。</small>
            <PocketButton
              size="sm"
              variant="soft"
              data-testid="tea-welcome-invite-btn"
              onClick={() => void openTeaInviteModal("dm").catch((e) => toast(errorText(e), true))}
            >
              <UserPlus size={14} />
              邀请好友
            </PocketButton>
          </div>
        )}
        {!groups && query.trim() && !visiblePeers.length && <p className="ap-note">没有匹配的结果</p>}
      </div>
    </section>
  );
}
