import { memo, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Eye,
  EyeOff,
  KeyRound,
  Link2,
  Lock,
  LogOut,
  Maximize2,
  MessageCircle,
  Minimize2,
  Pencil,
  Plus,
  RefreshCw,
  ShieldCheck,
  User,
  UserPlus,
  Users,
} from "lucide-react";
import {
  TEA_MAX_STATUS_LEN,
  TEA_MAX_TITLE_LEN,
  TEA_PROFILE_AVATAR_IDS,
  TEA_STATUS_PRESETS,
  type TeaDecryptedMessage,
  type TeaPeerView,
  type TeaPublicIdentity,
  type TeaRoomSummary,
} from "@herdr-pocket/protocol";
import {
  acceptPendingTeaInvite,
  applyTeaVaultSyncKey,
  closeTeaInviteModal,
  computeActivePeerSasFingerprint,
  computeGroupMaxEpoch,
  createTeaGroup,
  dismissPendingTeaInvite,
  ensureTeaHouseStarted,
  formatTeaClock,
  formatTeaCountdown,
  generateTeaInvite,
  leaveTeaRoom,
  maskTeaVaultSyncKey,
  openTeaInviteModal,
  openTeaSideThread,
  previewTeaInviteLink,
  regenerateTeaVaultSyncKey,
  resolveTeaAvatarSrc,
  resolveTeaSelfName,
  rotateTeaInvite,
  selectPinnedTeaPeers,
  selectTeaFullRoom,
  sendTeaMessage,
  setTeaCreateGroupOpen,
  setTeaE2eeModalOpen,
  setTeaRosterFilter,
  teaHouseStore,
  triggerDemoIncomingTeaInvite,
  updateTeaProfile,
  type TeaRosterFilter,
} from "../lib/teaHouse";
import {
  PocketBadge,
  PocketButton,
  PocketCheckbox,
  PocketIconButton,
  PocketInput,
  PocketModal,
  useToast,
} from "./PocketUI";

const AVATAR_LABELS: Readonly<Record<string, string>> = {
  "xiaoyang-color": "彩色小羊",
  "xiaoyang-ink": "星夜小羊",
  xiaoyang: "漫绘小羊",
  "kuro-cat": "黑猫",
  "shiba-dev": "柴犬",
  "fox-architect": "小狐",
  "panda-ops": "熊猫",
};

function RoomAvatar({
  room,
  selfIdentityId,
}: {
  room: TeaRoomSummary;
  selfIdentityId?: string | null;
}) {
  if (room.kind === "group") {
    const members = room.members.filter((m) => m.leftAt === null).slice(0, 4);
    return (
      <div className="tea-group-cluster" aria-hidden="true">
        {members.map((m) => (
          <img key={m.identityId} src={resolveTeaAvatarSrc(m.avatarId)} alt={m.displayName} />
        ))}
      </div>
    );
  }
  const peer = room.members.find((m) => m.identityId !== selfIdentityId) ?? room.members[0];
  return (
    <img
      className="tea-roster-av"
      src={resolveTeaAvatarSrc(peer?.avatarId)}
      alt={room.title}
    />
  );
}

function resolveRoomSubtitle(
  room: TeaRoomSummary,
  selfId: string | null | undefined,
  peers: readonly TeaPeerView[],
): string {
  if (room.kind === "group") {
    const activeCount = room.members.filter((m) => m.leftAt === null).length;
    const epoch = computeGroupMaxEpoch(room);
    return epoch > 0 ? `${activeCount} 位成员 · 纪元 E${epoch}` : `${activeCount} 位成员 · 群端到端加密`;
  }
  const member = room.members.find((m) => m.identityId !== selfId);
  const peerView = member ? peers.find((p) => p.peerIdentityId === member.identityId) : undefined;
  if (peerView?.statusText) return peerView.statusText;
  return member ? `端到端加密 · 指纹 ${member.fingerprint.slice(0, 11)}` : "端到端加密私聊";
}

function MessageList({
  messages,
  selfIdentityId,
  selfAvatarSrc,
  selfName,
  className,
}: {
  messages: readonly TeaDecryptedMessage[];
  selfIdentityId?: string | null;
  selfAvatarSrc: string;
  selfName: string;
  className: string;
}) {
  const endRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    endRef.current?.scrollIntoView({ block: "end" });
  }, [messages.length]);

  if (messages.length === 0) {
    return (
      <div className={className}>
        <div className="tea-empty-box">
          <Lock size={17} />
          <div style={{ fontSize: 12 }}>消息全部在设备本地加密后再经过中继转发</div>
        </div>
      </div>
    );
  }

  return (
    <div className={className} data-testid="tea-message-list">
      {messages.map((m) => {
        const isSelf = m.senderIdentityId === selfIdentityId;
        const avSrc = isSelf ? selfAvatarSrc : resolveTeaAvatarSrc(m.senderAvatarId);
        const senderLabel = isSelf ? selfName : m.senderDisplayName;
        return (
          <div key={m.msgId} className={`tea-msg${isSelf ? " is-self" : ""}`} data-testid="tea-message-row">
            <img className="tea-msg-av" src={avSrc} alt={senderLabel} />
            <div className="tea-msg-col">
              <div className="tea-msg-meta">
                <span>{senderLabel}</span>
                <span>·</span>
                <span className="num">{formatTeaClock(m.createdAt)}</span>
                {m.verified ? <Lock size={10} aria-label="端到端加密已核验" /> : null}
              </div>
              <div className="tea-bubble">
                {m.verified ? m.text : "（密文核验未通过，已拒绝展示）"}
              </div>
            </div>
          </div>
        );
      })}
      <div ref={endRef} />
    </div>
  );
}

function TeaAccountEditor({
  identity,
  onDone,
}: {
  identity: TeaPublicIdentity | null;
  onDone: () => void;
}) {
  const toast = useToast();
  const [nameDraft, setNameDraft] = useState(() => resolveTeaSelfName(identity));
  const [statusDraft, setStatusDraft] = useState(() => identity?.statusText ?? "");
  const [avatarDraft, setAvatarDraft] = useState<string>(() => identity?.avatarId || TEA_PROFILE_AVATAR_IDS[0]);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!identity) return;
    setNameDraft(resolveTeaSelfName(identity));
    setStatusDraft(identity.statusText ?? "");
    if (identity.avatarId) setAvatarDraft(identity.avatarId);
  }, [identity?.identityId]);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanName = nameDraft.trim();
    if (!cleanName) {
      toast("显示名称不能为空", true);
      return;
    }
    setSaving(true);
    try {
      await updateTeaProfile({
        displayName: cleanName,
        statusText: statusDraft.trim(),
        avatarId: avatarDraft,
      });
      toast("个人资料已更新并同步至全部设备");
      onDone();
    } catch {
      toast("保存资料失败，请稍后重试", true);
    } finally {
      setSaving(false);
    }
  };

  return (
    <form className="tea-account-editor" data-testid="tea-account-editor" onSubmit={(e) => void handleSave(e)}>
      <div className="tea-field">
        <label className="tea-field-label" htmlFor="tea-profile-name-field">我的显示名称</label>
        <PocketInput
          id="tea-profile-name-field"
          data-testid="tea-profile-name-input"
          value={nameDraft}
          maxLength={TEA_MAX_TITLE_LEN}
          onChange={(e) => setNameDraft(e.target.value)}
          placeholder="输入你在茶会中的昵称"
        />
      </div>

      <div className="tea-field">
        <label className="tea-field-label" htmlFor="tea-profile-status-field">我的个人状态 / 签名</label>
        <PocketInput
          id="tea-profile-status-field"
          data-testid="tea-profile-status-input"
          value={statusDraft}
          maxLength={TEA_MAX_STATUS_LEN}
          onChange={(e) => setStatusDraft(e.target.value)}
          placeholder="例如：在线 · 专注开发中"
        />
        <div className="tea-preset-chips">
          {TEA_STATUS_PRESETS.map((preset) => (
            <button
              key={preset}
              type="button"
              className={`tea-preset-chip${statusDraft.trim() === preset ? " is-active" : ""}`}
              data-testid={`tea-status-preset-${preset}`}
              onClick={() => setStatusDraft(preset)}
            >
              {preset}
            </button>
          ))}
        </div>
      </div>

      <div className="tea-field">
        <span className="tea-field-label">我的头像</span>
        <div className="tea-avatar-grid" data-testid="tea-profile-avatar-grid" role="radiogroup" aria-label="选择茶会头像">
          {TEA_PROFILE_AVATAR_IDS.map((id) => {
            const active = avatarDraft === id;
            return (
              <button
                key={id}
                type="button"
                role="radio"
                aria-checked={active}
                aria-label={AVATAR_LABELS[id] ?? id}
                title={AVATAR_LABELS[id] ?? id}
                className={`tea-avatar-pick${active ? " is-active" : ""}`}
                data-testid={`tea-profile-avatar-${id}`}
                onClick={() => setAvatarDraft(id)}
              >
                <img src={resolveTeaAvatarSrc(id)} alt={AVATAR_LABELS[id] ?? id} />
              </button>
            );
          })}
        </div>
      </div>

      <div className="row" style={{ justifyContent: "flex-end", gap: 6 }}>
        <PocketButton size="sm" variant="ghost" type="button" disabled={saving} onClick={onDone}>
          取消
        </PocketButton>
        <PocketButton
          size="sm"
          variant="primary"
          type="submit"
          data-testid="tea-profile-save-btn"
          disabled={saving || !nameDraft.trim()}
        >
          <Check size={12} />
          <span>{saving ? "保存中…" : "保存资料"}</span>
        </PocketButton>
      </div>
    </form>
  );
}

function GroupMemberDrawer({
  room,
  selfIdentityId,
  onInviteGroup,
  onLeaveGroup,
}: {
  room: TeaRoomSummary;
  selfIdentityId?: string | null;
  onInviteGroup: () => void;
  onLeaveGroup: () => void;
}) {
  const activeMembers = room.members.filter((m) => m.leftAt === null);
  const maxEpoch = computeGroupMaxEpoch(room);
  return (
    <div className="tea-group-members-drawer" data-testid="tea-side-group-members">
      <div className="tea-group-members-hd">
        <span>群成员（{activeMembers.length}）</span>
        <span className="tea-epoch-badge num">纪元 E{maxEpoch}</span>
      </div>
      <div className="tea-group-members-list">
        {activeMembers.map((m) => (
          <div key={m.identityId} className="tea-group-member-row">
            <img className="tea-msg-av" src={resolveTeaAvatarSrc(m.avatarId)} alt={m.displayName} />
            <div style={{ flex: 1, minWidth: 0 }}>
              <div className="truncate" style={{ fontSize: 12, fontWeight: 620 }}>
                {m.displayName}
                {m.identityId === selfIdentityId ? "（我）" : ""}
              </div>
              <div className="mono truncate" style={{ fontSize: 10, color: "var(--faint)" }}>
                E{m.keyEpoch} · {m.fingerprint.slice(0, 11)}
              </div>
            </div>
            {m.role === "owner" ? <span className="tea-role-tag">群主</span> : null}
          </div>
        ))}
      </div>
      <div className="row" style={{ gap: 6, marginTop: 6 }}>
        <PocketButton
          size="sm"
          variant="soft"
          style={{ flex: 1 }}
          data-testid="tea-side-group-invite-btn"
          onClick={onInviteGroup}
        >
          <UserPlus size={12} />
          <span>拉人进群</span>
        </PocketButton>
        <PocketButton
          size="sm"
          variant="ghost"
          data-testid="tea-side-group-leave-btn"
          onClick={onLeaveGroup}
        >
          <LogOut size={12} />
          <span>退群并轮换密钥</span>
        </PocketButton>
      </div>
    </div>
  );
}

/**
 * Unified Right Side-Card Tea House Panel mounted directly inside `#assistant-profile`
 * when `teaHouseEnabled === true` and the user selects the `茶会` tab.
 *
 * Organized into 4 genuinely useful TYPE cards:
 * 1. 「我的账号」 — Real editable user identity (displayName, statusText, avatar, fingerprint, vault sync key)
 * 2. 「茶友私聊」 — Real E2EE 1v1 friends (clean empty state on real Relay; zero fake demo friends)
 * 3. 「茶桌群聊」 — Real E2EE group rooms (member count, keyEpoch badge, unread dot, + 新建茶桌群)
 * 4. 「临时邀请与添加好友」 — 1-click 15-min `#k=` invite link with live MM:SS countdown + paste/verify
 */
export const TeaHouseSideCardPanel = memo(function TeaHouseSideCardPanel({
  onExpandFull,
}: {
  onExpandFull: () => void;
}) {
  const toast = useToast();
  const state = teaHouseStore.use((s) => s);
  const selfName = resolveTeaSelfName(state.identity);
  const selfAvatarSrc = resolveTeaAvatarSrc(state.identity?.avatarId);

  const [editingProfile, setEditingProfile] = useState(false);
  const [vaultExpanded, setVaultExpanded] = useState(false);
  const [revealVaultKey, setRevealVaultKey] = useState(false);
  const [vaultKeyInput, setVaultKeyInput] = useState("");
  const [vaultBusy, setVaultBusy] = useState(false);

  const [inviteBusy, setInviteBusy] = useState(false);
  const [pasteLink, setPasteLink] = useState("");
  const [now, setNow] = useState(() => Date.now());
  const inviteCardRef = useRef<HTMLDivElement>(null);

  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [membersOpen, setMembersOpen] = useState(false);

  useEffect(() => {
    void ensureTeaHouseStarted().catch(() => {});
  }, []);

  // Countdown tick ONLY runs while an active unexpired invite is displayed (zero idle timers).
  const activeInviteExpiresAt = state.activeInvite?.invite.expiresAt ?? 0;
  useEffect(() => {
    if (!activeInviteExpiresAt || activeInviteExpiresAt <= Date.now()) return;
    setNow(Date.now());
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [activeInviteExpiresAt]);

  useEffect(() => {
    setMembersOpen(false);
  }, [state.sideThreadRoomId]);

  const threadRoom = state.sideThreadRoomId
    ? state.rooms.find((r) => r.id === state.sideThreadRoomId) ?? null
    : null;
  const threadSas = computeActivePeerSasFingerprint(threadRoom, state.identity?.identityId);

  const dmRooms = useMemo(
    () => state.rooms.filter((r) => r.kind === "dm"),
    [state.rooms],
  );
  const groupRooms = useMemo(
    () => state.rooms.filter((r) => r.kind === "group"),
    [state.rooms],
  );

  const peerById = useMemo(() => {
    const map = new Map<string, TeaPeerView>();
    for (const p of state.peers) map.set(p.peerIdentityId, p);
    return map;
  }, [state.peers]);

  const activeInviteValid = Boolean(state.activeInvite && state.activeInvite.invite.expiresAt > now);

  const copyText = async (text: string, okMsg: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast(okMsg);
    } catch {
      toast("请手动选中并复制内容", true);
    }
  };

  const handleApplyVaultKey = async () => {
    const clean = vaultKeyInput.trim();
    if (clean.length < 8) {
      toast("同步密钥或口令至少需要 8 个字符", true);
      return;
    }
    setVaultBusy(true);
    try {
      await applyTeaVaultSyncKey(clean);
      setVaultKeyInput("");
      toast(state.vaultLocked ? "多端密钥保险箱已解锁并同步" : "已更新多端零知识同步密钥");
    } catch {
      toast("同步密钥校验失败，请核对后重试", true);
    } finally {
      setVaultBusy(false);
    }
  };

  const handleGenerateInvite = async () => {
    setInviteBusy(true);
    try {
      await generateTeaInvite("dm");
      toast("已生成 15 分钟单次临时邀请链接");
    } catch {
      toast("生成临时邀请链接失败", true);
    } finally {
      setInviteBusy(false);
    }
  };

  const handleRotateInvite = async () => {
    setInviteBusy(true);
    try {
      await rotateTeaInvite();
      toast("已作废旧链接并换发新的 15 分钟临时链接");
    } catch {
      toast("刷新临时链接失败", true);
    } finally {
      setInviteBusy(false);
    }
  };

  const handleVerifyIncoming = async () => {
    const clean = pasteLink.trim();
    if (!clean) return;
    setInviteBusy(true);
    try {
      await previewTeaInviteLink(clean);
      setPasteLink("");
    } catch {
      toast("邀请链接无效或已过期，请核对完整链接", true);
    } finally {
      setInviteBusy(false);
    }
  };

  const handleDemoIncoming = async () => {
    setInviteBusy(true);
    try {
      await triggerDemoIncomingTeaInvite();
    } catch {
      toast("发起模拟邀请失败", true);
    } finally {
      setInviteBusy(false);
    }
  };

  const handleSideSend = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!threadRoom || !draft.trim() || sending) return;
    const text = draft.trim();
    setDraft("");
    setSending(true);
    try {
      await sendTeaMessage(threadRoom.id, text);
    } catch {
      toast("发送端到端加密消息失败", true);
      setDraft(text);
    } finally {
      setSending(false);
    }
  };

  const handleLeaveSideGroup = async () => {
    if (!threadRoom || threadRoom.kind !== "group") return;
    try {
      await leaveTeaRoom(threadRoom.id);
      toast("已退出群聊，其余成员将自动轮换新纪元密钥");
    } catch {
      toast("退出群聊失败", true);
    }
  };

  // Inline E2EE Chat Thread inside `#assistant-profile`
  if (threadRoom) {
    return (
      <div className="tea-side-thread" data-testid="tea-side-thread">
        <div className="tea-side-thread-hd">
          <PocketIconButton
            size="sm"
            tooltip="返回茶会卡片"
            data-testid="tea-side-thread-back-btn"
            onClick={() => openTeaSideThread(null)}
          >
            <ArrowLeft size={14} />
          </PocketIconButton>
          <RoomAvatar room={threadRoom} selfIdentityId={state.identity?.identityId} />
          <div style={{ flex: 1, minWidth: 0 }}>
            <div className="truncate" style={{ fontSize: 13, fontWeight: 700 }}>{threadRoom.title}</div>
            <button
              type="button"
              className="tea-thread-sub-btn truncate"
              data-testid="tea-side-thread-sas-btn"
              title="点击查看端到端安全核验码"
              onClick={() => setTeaE2eeModalOpen(true)}
            >
              <Lock size={10} />
              <span className="truncate">
                {threadRoom.kind === "dm" && threadSas
                  ? `SAS ${threadSas.slice(0, 11)}`
                  : resolveRoomSubtitle(threadRoom, state.identity?.identityId, state.peers)}
              </span>
            </button>
          </div>
          {threadRoom.kind === "group" ? (
            <PocketIconButton
              size="sm"
              tooltip="群成员与密钥纪元"
              active={membersOpen}
              data-testid="tea-side-group-members-toggle"
              onClick={() => setMembersOpen((v) => !v)}
            >
              <Users size={13} />
            </PocketIconButton>
          ) : null}
          <PocketIconButton
            size="sm"
            tooltip="展开到全屏茶会栏目"
            data-testid="tea-side-expand-full-btn"
            onClick={() => {
              selectTeaFullRoom(threadRoom.id);
              onExpandFull();
            }}
          >
            <Maximize2 size={13} />
          </PocketIconButton>
        </div>

        {threadRoom.kind === "group" && membersOpen ? (
          <GroupMemberDrawer
            room={threadRoom}
            selfIdentityId={state.identity?.identityId}
            onInviteGroup={() => void openTeaInviteModal("group", threadRoom.id).catch(() => toast("生成入群链接失败", true))}
            onLeaveGroup={() => void handleLeaveSideGroup()}
          />
        ) : null}

        <MessageList
          messages={state.messagesByRoom[threadRoom.id] ?? []}
          selfIdentityId={state.identity?.identityId}
          selfAvatarSrc={selfAvatarSrc}
          selfName={selfName}
          className="tea-side-thread-msgs"
        />

        <form className="tea-side-composer" onSubmit={(e) => void handleSideSend(e)}>
          <PocketInput
            className="tea-side-input"
            data-testid="tea-side-input"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder="发送端到端加密消息…"
            autoComplete="off"
          />
          <button
            type="submit"
            className="tea-side-send"
            data-testid="tea-side-send-btn"
            disabled={!draft.trim() || sending}
            aria-label="发送加密消息"
          >
            <ArrowUp size={14} />
          </button>
        </form>
      </div>
    );
  }

  return (
    <div className="tea-side-panel" data-testid="tea-side-panel">
      {/* TYPE Card 1: 「我的账号」 Real User Identity & Zero-Knowledge Vault */}
      <section className="tea-type-card" data-testid="tea-type-card-account" aria-label="我的账号">
        <div className="tea-type-card-hd">
          <div className="tea-type-title">
            <User size={13} />
            <span>我的账号</span>
          </div>
          <div className="row" style={{ gap: 4 }}>
            <PocketButton
              size="sm"
              variant="ghost"
              className="tea-mini-action"
              data-testid="tea-account-edit-btn"
              disabled={state.vaultLocked}
              onClick={() => setEditingProfile((v) => !v)}
            >
              <Pencil size={11} />
              <span>{editingProfile ? "收起" : "编辑"}</span>
            </PocketButton>
          </div>
        </div>

        <div className="tea-account-summary">
          <img className="tea-account-av" src={selfAvatarSrc} alt={selfName} />
          <div style={{ flex: 1, minWidth: 0 }}>
            <div className="tea-account-name-row">
              <strong className="truncate" data-testid="tea-account-display-name">{selfName}</strong>
              <span className="tea-online-dot" aria-hidden="true" />
            </div>
            <div className="tea-account-status truncate" data-testid="tea-account-status-text">
              {state.identity?.statusText || "暂未设置个人状态"}
            </div>
          </div>
        </div>

        {editingProfile && !state.vaultLocked ? (
          <TeaAccountEditor
            identity={state.identity}
            onDone={() => setEditingProfile(false)}
          />
        ) : null}

        <div className="tea-fp-strip">
          <Lock size={11} aria-hidden="true" />
          <span className="mono truncate" data-testid="tea-account-fingerprint" title={state.identity?.fingerprint ?? ""}>
            {state.identity ? state.identity.fingerprint : state.vaultLocked ? "等待同步密钥解锁" : "初始化加密身份中…"}
          </span>
          {state.identity ? (
            <button
              type="button"
              className="tea-inline-icon-btn"
              data-testid="tea-account-copy-fp-btn"
              title="复制 Ed25519 + X25519 公钥指纹"
              aria-label="复制公钥指纹"
              onClick={() => void copyText(state.identity!.fingerprint, "已复制我的安全指纹")}
            >
              <Copy size={11} />
            </button>
          ) : null}
        </div>

        <div className="tea-vault-box" data-testid="tea-side-vault-section">
          <div className="tea-vault-hd">
            <button
              type="button"
              className="tea-vault-toggle"
              data-testid="tea-side-vault-toggle-btn"
              aria-expanded={vaultExpanded || state.vaultLocked}
              onClick={() => setVaultExpanded((v) => !v)}
            >
              <KeyRound size={11.5} />
              <span>{state.vaultLocked ? "云端密钥待解锁" : "多端同步密钥"}</span>
              {vaultExpanded || state.vaultLocked ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
            </button>
            <button
              type="button"
              className="tea-text-link"
              data-testid="tea-side-e2ee-btn"
              onClick={() => setTeaE2eeModalOpen(true)}
            >
              安全详情
            </button>
          </div>

          {vaultExpanded || state.vaultLocked ? (
            <div className="tea-vault-body">
              {!state.vaultLocked && state.vaultSyncKey ? (
                <>
                  <div className="tea-vault-key-line mono" data-testid="tea-side-vault-key-display">
                    {revealVaultKey ? state.vaultSyncKey : maskTeaVaultSyncKey(state.vaultSyncKey)}
                  </div>
                  <div className="row" style={{ gap: 6 }}>
                    <PocketButton
                      size="sm"
                      variant="ghost"
                      style={{ flex: 1 }}
                      data-testid="tea-side-toggle-vault-key-btn"
                      onClick={() => setRevealVaultKey((v) => !v)}
                    >
                      {revealVaultKey ? <EyeOff size={11.5} /> : <Eye size={11.5} />}
                      <span>{revealVaultKey ? "隐藏" : "显示"}</span>
                    </PocketButton>
                    <PocketButton
                      size="sm"
                      variant="soft"
                      style={{ flex: 1 }}
                      data-testid="tea-side-copy-vault-key-btn"
                      onClick={() => void copyText(state.vaultSyncKey!, "已复制多端零知识同步密钥")}
                    >
                      <Copy size={11.5} />
                      <span>复制</span>
                    </PocketButton>
                  </div>
                </>
              ) : null}

              <div className="row" style={{ gap: 5 }}>
                <PocketInput
                  type="password"
                  data-testid="tea-side-vault-key-input"
                  value={vaultKeyInput}
                  onChange={(e) => setVaultKeyInput(e.target.value)}
                  placeholder={state.vaultLocked ? "输入主设备同步密钥解锁" : "跨设备导入密钥 / 口令"}
                />
                <PocketButton
                  size="sm"
                  variant="primary"
                  data-testid="tea-side-apply-vault-key-btn"
                  disabled={vaultBusy || vaultKeyInput.trim().length < 8}
                  onClick={() => void handleApplyVaultKey()}
                >
                  {state.vaultLocked ? "解锁" : "导入"}
                </PocketButton>
              </div>
            </div>
          ) : null}
        </div>
      </section>

      {/* TYPE Card 2: 「茶友私聊」 Real E2EE 1v1 Friends */}
      <section className="tea-type-card" data-testid="tea-type-card-dm" aria-label="茶友私聊">
        <div className="tea-type-card-hd">
          <div className="tea-type-title">
            <MessageCircle size={13} />
            <span>茶友私聊</span>
            <span className="tea-type-count num">{dmRooms.length}</span>
          </div>
          <PocketIconButton
            size="sm"
            tooltip="展开全屏茶会栏目"
            data-testid="tea-side-open-full-btn"
            onClick={onExpandFull}
          >
            <Maximize2 size={12} />
          </PocketIconButton>
        </div>

        {dmRooms.length === 0 ? (
          <div className="tea-type-empty" data-testid="tea-dm-empty">
            <div>还没有已添加的茶友</div>
            <div className="faint">通过下方「临时邀请」发送或粘贴 15 分钟加密链接即可添加真实好友</div>
            <PocketButton
              size="sm"
              variant="soft"
              data-testid="tea-dm-empty-jump-invite-btn"
              onClick={() => inviteCardRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" })}
            >
              <Link2 size={12} />
              <span>去生成临时邀请</span>
            </PocketButton>
          </div>
        ) : (
          <div className="tea-type-list">
            {dmRooms.map((room) => {
              const peerMember = room.members.find((m) => m.identityId !== state.identity?.identityId);
              const peerView = peerMember ? peerById.get(peerMember.identityId) : undefined;
              const msgs = state.messagesByRoom[room.id] ?? [];
              const last = msgs[msgs.length - 1];
              const unread = state.unreadByRoom[room.id] ?? 0;
              const sub = last
                ? last.verified
                  ? last.text
                  : "端到端密文消息"
                : peerView?.statusText || "已建立端到端加密私聊";
              return (
                <button
                  key={room.id}
                  type="button"
                  className="tea-type-row"
                  data-testid="tea-side-dm-row"
                  data-room-id={room.id}
                  onClick={() => openTeaSideThread(room.id)}
                >
                  <RoomAvatar room={room} selfIdentityId={state.identity?.identityId} />
                  <div className="tea-type-row-body">
                    <div className="tea-type-row-top">
                      <span className="tea-type-row-name truncate">{room.title}</span>
                      <span className="tea-type-row-time num">{formatTeaClock(last?.createdAt ?? room.updatedAt)}</span>
                    </div>
                    <div className="tea-type-row-bottom">
                      <span className="tea-type-row-sub truncate">{sub}</span>
                      {unread > 0 ? <span className="tea-unread-pill num">{unread}</span> : null}
                    </div>
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </section>

      {/* TYPE Card 3: 「茶桌群聊」 Real E2EE Group Rooms */}
      <section className="tea-type-card" data-testid="tea-type-card-groups" aria-label="茶桌群聊">
        <div className="tea-type-card-hd">
          <div className="tea-type-title">
            <Users size={13} />
            <span>茶桌群聊</span>
            <span className="tea-type-count num">{groupRooms.length}</span>
          </div>
          <PocketButton
            size="sm"
            variant="soft"
            className="tea-mini-action"
            data-testid="tea-side-create-group-btn"
            disabled={state.vaultLocked}
            onClick={() => setTeaCreateGroupOpen(true)}
          >
            <Plus size={11} />
            <span>新建茶桌群</span>
          </PocketButton>
        </div>

        {groupRooms.length === 0 ? (
          <div className="tea-type-empty" data-testid="tea-groups-empty">
            <div>还没有茶桌群聊</div>
            <div className="faint">采用发送者密钥端到端加密，离群自动轮换新纪元密钥</div>
          </div>
        ) : (
          <div className="tea-type-list">
            {groupRooms.map((room) => {
              const activeCount = room.members.filter((m) => m.leftAt === null).length;
              const epoch = computeGroupMaxEpoch(room);
              const msgs = state.messagesByRoom[room.id] ?? [];
              const last = msgs[msgs.length - 1];
              const unread = state.unreadByRoom[room.id] ?? 0;
              return (
                <button
                  key={room.id}
                  type="button"
                  className="tea-type-row"
                  data-testid="tea-side-group-row"
                  data-room-id={room.id}
                  onClick={() => openTeaSideThread(room.id)}
                >
                  <RoomAvatar room={room} selfIdentityId={state.identity?.identityId} />
                  <div className="tea-type-row-body">
                    <div className="tea-type-row-top">
                      <span className="tea-type-row-name truncate">{room.title}</span>
                      <span className="tea-epoch-badge num" data-testid="tea-group-epoch-badge">
                        E{epoch}
                      </span>
                    </div>
                    <div className="tea-type-row-bottom">
                      <span className="tea-type-row-sub truncate">
                        {activeCount} 人 · {last ? (last.verified ? last.text : "加密消息") : "群端到端加密"}
                      </span>
                      {unread > 0 ? <span className="tea-unread-pill num">{unread}</span> : null}
                    </div>
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </section>

      {/* TYPE Card 4: 「临时邀请与添加好友」 15-min #k= Single-Use Invite + Paste/Verify */}
      <section
        ref={inviteCardRef}
        className="tea-type-card"
        data-testid="tea-type-card-invite"
        aria-label="临时邀请与添加好友"
      >
        <div className="tea-type-card-hd">
          <div className="tea-type-title">
            <Link2 size={13} />
            <span>临时邀请与添加好友</span>
          </div>
          <span className="tea-type-pill">15 分钟单次</span>
        </div>

        {activeInviteValid && state.activeInvite ? (
          <div className="tea-invite-inline">
            <div className="tea-invite-inline-url">
              <span className="mono truncate" data-testid="tea-side-invite-url">
                {state.activeInvite.url}
              </span>
              <span className="tea-invite-cd num" data-testid="tea-side-invite-countdown">
                {formatTeaCountdown(state.activeInvite.invite.expiresAt, now)}
              </span>
            </div>
            <div className="row" style={{ gap: 6 }}>
              <PocketButton
                size="sm"
                variant="primary"
                style={{ flex: 1 }}
                data-testid="tea-side-copy-invite-btn"
                onClick={() => void copyText(state.activeInvite!.url, "已复制 15 分钟单次临时邀请链接")}
              >
                <Copy size={11.5} />
                <span>复制链接</span>
              </PocketButton>
              <PocketButton
                size="sm"
                variant="ghost"
                data-testid="tea-side-rotate-invite-btn"
                disabled={inviteBusy}
                onClick={() => void handleRotateInvite()}
              >
                <RefreshCw size={11.5} />
                <span>换新</span>
              </PocketButton>
            </div>
          </div>
        ) : (
          <PocketButton
            size="sm"
            variant="primary"
            style={{ width: "100%" }}
            data-testid="tea-side-gen-invite-btn"
            disabled={inviteBusy || state.vaultLocked}
            onClick={() => void handleGenerateInvite()}
          >
            <UserPlus size={12} />
            <span>{inviteBusy ? "生成中…" : "生成 15 分钟临时邀请链接"}</span>
          </PocketButton>
        )}

        <div className="tea-invite-paste">
          <PocketInput
            data-testid="tea-side-paste-invite-input"
            value={pasteLink}
            onChange={(e) => setPasteLink(e.target.value)}
            placeholder="粘贴好友发来的临时链接…"
          />
          <PocketButton
            size="sm"
            variant="soft"
            data-testid="tea-side-verify-invite-btn"
            disabled={!pasteLink.trim() || inviteBusy || state.vaultLocked}
            onClick={() => void handleVerifyIncoming()}
          >
            核验
          </PocketButton>
        </div>

        {state.isDemoMode ? (
          <PocketButton
            size="sm"
            variant="ghost"
            style={{ width: "100%" }}
            data-testid="tea-side-demo-invite-btn"
            disabled={inviteBusy}
            onClick={() => void handleDemoIncoming()}
          >
            <ShieldCheck size={12} />
            <span>模拟好友发来邀请（核验指纹）</span>
          </PocketButton>
        ) : null}
      </section>
    </div>
  );
});

function FilterPills({
  value,
  onChange,
}: {
  value: TeaRosterFilter;
  onChange: (next: TeaRosterFilter) => void;
}) {
  return (
    <div className="tea-filter-row" role="tablist" aria-label="茶会会话筛选">
      {(
        [
          ["all", "全部"],
          ["dm", "茶友"],
          ["group", "茶桌群聊"],
        ] as const
      ).map(([id, label]) => (
        <button
          key={id}
          type="button"
          role="tab"
          aria-selected={value === id}
          className={`tea-filter-pill${value === id ? " is-active" : ""}`}
          data-testid={`tea-filter-${id}`}
          onClick={() => onChange(id)}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

function PinnedFriendsStrip({
  peers,
  rooms,
  selfIdentityId,
  onPickRoom,
}: {
  peers: readonly TeaPeerView[];
  rooms: readonly TeaRoomSummary[];
  selfIdentityId?: string | null;
  onPickRoom: (roomId: string) => void;
}) {
  const pinned = useMemo(
    () => selectPinnedTeaPeers(peers, selfIdentityId),
    [peers, selfIdentityId],
  );
  if (pinned.length === 0) return null;

  return (
    <div className="tea-pinned-strip" data-testid="tea-pinned-strip">
      {pinned.map((peer) => {
        const dmRoom = rooms.find(
          (r) => r.kind === "dm" && r.members.some((m) => m.identityId === peer.peerIdentityId),
        );
        return (
          <button
            key={peer.peerIdentityId}
            type="button"
            className="tea-pinned-btn"
            data-testid={`tea-pinned-peer-${peer.peerIdentityId}`}
            onClick={() => {
              if (dmRoom) onPickRoom(dmRoom.id);
            }}
          >
            <span className={`tea-pinned-shell${peer.status === "协同中" ? " is-collab" : ""}`}>
              <img src={resolveTeaAvatarSrc(peer.avatarId)} alt={peer.displayName} />
            </span>
            <span className="tea-pinned-name">{peer.displayName.split(" · ")[0] ?? peer.displayName}</span>
            <span className="tea-pinned-sub truncate">{peer.statusText || peer.status || "在线"}</span>
          </button>
        );
      })}
    </div>
  );
}

function RosterList({
  rooms,
  peers,
  filter,
  selectedRoomId,
  selfIdentityId,
  messagesByRoom,
  unreadByRoom,
  onSelect,
}: {
  rooms: readonly TeaRoomSummary[];
  peers: readonly TeaPeerView[];
  filter: TeaRosterFilter;
  selectedRoomId: string | null;
  selfIdentityId?: string | null;
  messagesByRoom: Record<string, TeaDecryptedMessage[]>;
  unreadByRoom: Record<string, number>;
  onSelect: (roomId: string) => void;
}) {
  const filtered = useMemo(() => {
    if (filter === "all") return rooms;
    return rooms.filter((r) => r.kind === filter);
  }, [rooms, filter]);

  if (filtered.length === 0) {
    return (
      <div className="tea-empty-box">
        <Users size={18} />
        <div style={{ fontSize: 12.5 }}>
          {filter === "group" ? "还没有茶桌群聊，点上方「建群」即可发起" : "点击「邀请茶友」生成 15 分钟单次加密邀请链接"}
        </div>
      </div>
    );
  }

  return (
    <div className="tea-roster-list" data-testid="tea-roster-list">
      {filtered.map((room) => {
        const msgs = messagesByRoom[room.id] ?? [];
        const last = msgs[msgs.length - 1];
        const unread = unreadByRoom[room.id] ?? 0;
        const preview = last
          ? last.verified
            ? last.text
            : "端到端密文消息"
          : resolveRoomSubtitle(room, selfIdentityId, peers);
        return (
          <button
            key={room.id}
            type="button"
            className={`tea-roster-row${selectedRoomId === room.id ? " is-selected" : ""}`}
            data-testid={`tea-room-row-${room.kind}`}
            data-room-id={room.id}
            onClick={() => onSelect(room.id)}
          >
            <RoomAvatar room={room} selfIdentityId={selfIdentityId} />
            <div className="tea-roster-body">
              <div className="tea-roster-top">
                <span className="tea-roster-name">{room.title}</span>
                <span className="tea-roster-time num">{formatTeaClock(last?.createdAt ?? room.updatedAt)}</span>
              </div>
              <div className="tea-roster-bottom">
                <span className="tea-roster-prev">{preview}</span>
                {unread > 0 ? <span className="tea-unread-pill num">{unread}</span> : null}
              </div>
            </div>
          </button>
        );
      })}
    </div>
  );
}

/**
 * Full-Stage Expanded Tea House View (Topbar 4th Tab `茶会`),
 * synced seamlessly with the unified side-card `teaHouseStore` and real editable user profile.
 */
export const TeaHouseFullStage = memo(function TeaHouseFullStage({
  onShrinkToSideCard,
}: {
  onShrinkToSideCard: () => void;
}) {
  const toast = useToast();
  const state = teaHouseStore.use((s) => s);
  const selfName = resolveTeaSelfName(state.identity);
  const selfAvatarSrc = resolveTeaAvatarSrc(state.identity?.avatarId);

  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [editingSelf, setEditingSelf] = useState(false);
  const [membersOpen, setMembersOpen] = useState(false);

  useEffect(() => {
    void ensureTeaHouseStarted().catch(() => {});
  }, []);

  const activeRoom =
    state.rooms.find((r) => r.id === state.activeRoomId) ?? state.rooms[0] ?? null;

  useEffect(() => {
    setMembersOpen(false);
  }, [activeRoom?.id]);

  const handleFullSend = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeRoom || !draft.trim() || sending) return;
    const text = draft.trim();
    setDraft("");
    setSending(true);
    try {
      await sendTeaMessage(activeRoom.id, text);
    } catch {
      toast("发送加密消息失败", true);
      setDraft(text);
    } finally {
      setSending(false);
    }
  };

  const handleLeaveGroup = async () => {
    if (!activeRoom || activeRoom.kind !== "group") return;
    try {
      await leaveTeaRoom(activeRoom.id);
      toast("已退出群聊，其余成员将自动轮换群密钥");
    } catch {
      toast("退出群聊失败", true);
    }
  };

  return (
    <section className="tea-full" data-testid="tea-full-stage" aria-label="茶会全屏空间">
      <div className="tea-rail">
        <div className="tea-hd">
          <span className="tea-title">茶会</span>
          <PocketBadge tone="mint">
            <Lock size={10} />
            <span>端到端加密</span>
          </PocketBadge>
        </div>

        {/* Real Editable Self User Profile Card */}
        <div className="tea-self-card-wrap">
          <div className="tea-self-card" data-testid="tea-self-card">
            <img className="tea-self-av" src={selfAvatarSrc} alt={selfName} />
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 13.5, fontWeight: 700, display: "flex", alignItems: "center", gap: 6 }}>
                <span className="truncate">{selfName}</span>
                <span style={{ fontSize: 10.5, color: "var(--mint-text)", fontWeight: 650, flexShrink: 0 }}>在线</span>
              </div>
              <div className="truncate" style={{ fontSize: 11, color: "var(--muted)", marginTop: 2 }}>
                {state.identity?.statusText ||
                  (state.identity ? `指纹 ${state.identity.fingerprint.slice(0, 11)}` : "初始化密钥中…")}
              </div>
            </div>
            <PocketIconButton
              size="sm"
              tooltip="编辑我的茶会资料"
              active={editingSelf}
              data-testid="tea-full-edit-profile-btn"
              disabled={state.vaultLocked}
              onClick={() => setEditingSelf((v) => !v)}
            >
              <Pencil size={13} />
            </PocketIconButton>
            <PocketIconButton
              size="sm"
              tooltip="查看安全指纹与多端同步密钥"
              data-testid="tea-self-verify-btn"
              onClick={() => setTeaE2eeModalOpen(true)}
            >
              <ShieldCheck size={14} />
            </PocketIconButton>
          </div>

          {editingSelf && !state.vaultLocked ? (
            <div style={{ padding: "0 12px 10px" }}>
              <TeaAccountEditor identity={state.identity} onDone={() => setEditingSelf(false)} />
            </div>
          ) : null}
        </div>

        <div className="tea-self-actions">
          <PocketButton
            size="sm"
            variant="primary"
            data-testid="tea-full-invite-btn"
            disabled={state.vaultLocked}
            onClick={() => void openTeaInviteModal("dm").catch(() => toast("生成邀请链接失败", true))}
          >
            <UserPlus size={12} />
            <span>邀请茶友</span>
          </PocketButton>
          <PocketButton
            size="sm"
            variant="ghost"
            data-testid="tea-full-create-group-btn"
            disabled={state.vaultLocked}
            onClick={() => setTeaCreateGroupOpen(true)}
          >
            <Users size={12} />
            <span>建群</span>
          </PocketButton>
        </div>

        {state.vaultLocked ? (
          <div
            className="tea-fp-box"
            data-testid="tea-full-vault-locked"
            style={{ margin: "0 12px 10px", textAlign: "left" }}
          >
            <div style={{ fontSize: 12, fontWeight: 700, color: "var(--ink)" }}>云端密钥保险箱待解锁</div>
            <div style={{ fontSize: 11.5, color: "var(--muted)", lineHeight: 1.5 }}>
              中继无法读取私钥，请从已登录设备复制同步密钥并解锁。
            </div>
            <PocketButton
              size="sm"
              variant="primary"
              data-testid="tea-full-unlock-vault-btn"
              onClick={() => setTeaE2eeModalOpen(true)}
            >
              <KeyRound size={12} />
              <span>输入多端同步密钥</span>
            </PocketButton>
          </div>
        ) : null}

        <PinnedFriendsStrip
          peers={state.peers}
          rooms={state.rooms}
          selfIdentityId={state.identity?.identityId}
          onPickRoom={selectTeaFullRoom}
        />
        <FilterPills value={state.filter} onChange={setTeaRosterFilter} />
        <RosterList
          rooms={state.rooms}
          peers={state.peers}
          filter={state.filter}
          selectedRoomId={activeRoom?.id ?? null}
          selfIdentityId={state.identity?.identityId}
          messagesByRoom={state.messagesByRoom}
          unreadByRoom={state.unreadByRoom}
          onSelect={selectTeaFullRoom}
        />
      </div>

      <div className="tea-chat-pane">
        {activeRoom ? (
          <>
            <div className="tea-chat-hd">
              <div style={{ display: "flex", alignItems: "center", gap: 11, minWidth: 0 }}>
                <RoomAvatar room={activeRoom} selfIdentityId={state.identity?.identityId} />
                <div style={{ minWidth: 0 }}>
                  <div className="truncate" style={{ fontSize: 14.5, fontWeight: 700 }}>{activeRoom.title}</div>
                  <div className="truncate" style={{ fontSize: 11.5, color: "var(--faint)" }}>
                    {resolveRoomSubtitle(activeRoom, state.identity?.identityId, state.peers)}
                  </div>
                </div>
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
                {activeRoom.kind === "group" ? (
                  <>
                    <PocketButton
                      size="sm"
                      variant="ghost"
                      data-testid="tea-group-members-btn"
                      onClick={() => setMembersOpen((v) => !v)}
                    >
                      <Users size={12} />
                      <span>成员</span>
                    </PocketButton>
                    <PocketButton
                      size="sm"
                      variant="ghost"
                      data-testid="tea-group-invite-btn"
                      onClick={() =>
                        void openTeaInviteModal("group", activeRoom.id).catch(() =>
                          toast("生成入群邀请链接失败", true),
                        )
                      }
                    >
                      <UserPlus size={12} />
                      <span>拉人进群</span>
                    </PocketButton>
                    <PocketButton
                      size="sm"
                      variant="ghost"
                      data-testid="tea-group-leave-btn"
                      onClick={() => void handleLeaveGroup()}
                    >
                      <LogOut size={12} />
                      <span>退群</span>
                    </PocketButton>
                  </>
                ) : null}
                <PocketButton
                  size="sm"
                  variant="ghost"
                  data-testid="tea-full-e2ee-btn"
                  onClick={() => setTeaE2eeModalOpen(true)}
                >
                  <Lock size={12} />
                  <span>安全核验</span>
                </PocketButton>
                <PocketButton
                  size="sm"
                  variant="ghost"
                  data-testid="tea-shrink-to-sidecard-btn"
                  onClick={onShrinkToSideCard}
                >
                  <Minimize2 size={12} />
                  <span>缩回侧卡</span>
                </PocketButton>
              </div>
            </div>

            {activeRoom.kind === "group" && membersOpen ? (
              <div style={{ padding: "8px 18px 0" }}>
                <GroupMemberDrawer
                  room={activeRoom}
                  selfIdentityId={state.identity?.identityId}
                  onInviteGroup={() =>
                    void openTeaInviteModal("group", activeRoom.id).catch(() =>
                      toast("生成入群邀请链接失败", true),
                    )
                  }
                  onLeaveGroup={() => void handleLeaveGroup()}
                />
              </div>
            ) : null}

            <MessageList
              messages={state.messagesByRoom[activeRoom.id] ?? []}
              selfIdentityId={state.identity?.identityId}
              selfAvatarSrc={selfAvatarSrc}
              selfName={selfName}
              className="tea-chat-body"
            />

            <div className="tea-composer-wrap">
              <form className="composer-card is-orb-pill tea-full-composer" onSubmit={(e) => void handleFullSend(e)}>
                <input
                  type="text"
                  className="tea-full-input"
                  data-testid="tea-full-input"
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  placeholder="发送端到端加密消息…"
                  autoComplete="off"
                />
                <button
                  type="submit"
                  className="pk-icon-btn active composer-send is-orb-action"
                  data-testid="tea-full-send-btn"
                  disabled={!draft.trim() || sending}
                  aria-label="发送消息"
                >
                  <ArrowUp size={15} />
                </button>
              </form>
            </div>
          </>
        ) : (
          <div className="tea-empty-box">
            <Users size={24} />
            <div style={{ fontSize: 14, fontWeight: 700, color: "var(--ink)" }}>欢迎来到茶会</div>
            <div style={{ fontSize: 12.5, maxWidth: 320 }}>
              点击「邀请茶友」生成 15 分钟单次有效链接，或创建一个端到端加密的茶桌群聊。
            </div>
            <div className="row" style={{ marginTop: 6 }}>
              <PocketButton
                size="sm"
                variant="primary"
                onClick={() => void openTeaInviteModal("dm").catch(() => toast("生成邀请链接失败", true))}
              >
                <UserPlus size={13} />
                <span>邀请茶友</span>
              </PocketButton>
              <PocketButton size="sm" variant="ghost" onClick={onShrinkToSideCard}>
                <Minimize2 size={13} />
                <span>缩回侧卡</span>
              </PocketButton>
            </div>
          </div>
        )}
      </div>
    </section>
  );
});

/**
 * All 4 PocketModal dialogs for Tea House (mounted ONLY when teaHouseEnabled === true):
 * 1. Ephemeral 15-min single-use invite modal (with countdown, copy, rotate, paste incoming link)
 * 2. Incoming friend / group confirmation modal (peer avatar + bilateral SAS fingerprint)
 * 3. Create E2EE Group Chat modal
 * 4. E2EE Security Fingerprint & Multi-Device Zero-Knowledge Vault Sync modal
 */
export const TeaHouseModals = memo(function TeaHouseModals() {
  const toast = useToast();
  const state = teaHouseStore.use((s) => s);
  const selfName = resolveTeaSelfName(state.identity);
  const selfAvatarSrc = resolveTeaAvatarSrc(state.identity?.avatarId);

  const [now, setNow] = useState(() => Date.now());
  const [pasteLink, setPasteLink] = useState("");
  const [busyAction, setBusyAction] = useState(false);

  const [groupTitle, setGroupTitle] = useState("");
  const [pickedMembers, setPickedMembers] = useState<string[]>([]);

  const [vaultKeyInput, setVaultKeyInput] = useState("");
  const [revealVaultKey, setRevealVaultKey] = useState(false);
  const [vaultKeyBusy, setVaultKeyBusy] = useState(false);

  useEffect(() => {
    if (!state.inviteModalOpen || !state.activeInvite) return;
    setNow(Date.now());
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [state.inviteModalOpen, state.activeInvite]);

  const activeRoom =
    state.rooms.find((r) => r.id === state.activeRoomId) ?? state.rooms[0] ?? null;
  const activePeerSas = computeActivePeerSasFingerprint(activeRoom, state.identity?.identityId);

  const handleCopyInvite = async () => {
    if (!state.activeInvite) return;
    try {
      await navigator.clipboard.writeText(state.activeInvite.url);
      toast("已复制 15 分钟单次临时邀请链接");
    } catch {
      toast("请手动选中并复制临时链接", true);
    }
  };

  const handleRotate = async () => {
    setBusyAction(true);
    try {
      await rotateTeaInvite();
      toast("已作废旧链接并生成新的 15 分钟邀请链接");
    } catch {
      toast("刷新链接失败", true);
    } finally {
      setBusyAction(false);
    }
  };

  const handlePreviewPasted = async () => {
    if (!pasteLink.trim()) return;
    setBusyAction(true);
    try {
      await previewTeaInviteLink(pasteLink.trim());
      setPasteLink("");
    } catch {
      toast("解析邀请链接失败，请确认链接完整且未过期", true);
    } finally {
      setBusyAction(false);
    }
  };

  const handleDemoIncoming = async () => {
    setBusyAction(true);
    try {
      await triggerDemoIncomingTeaInvite();
    } catch {
      toast("演示邀请失败", true);
    } finally {
      setBusyAction(false);
    }
  };

  const handleAcceptInvite = async () => {
    setBusyAction(true);
    try {
      const res = await acceptPendingTeaInvite();
      toast(`${res.peer.displayName} 已加入茶会，原临时链接已自动作废`);
    } catch {
      toast("接受邀请失败", true);
    } finally {
      setBusyAction(false);
    }
  };

  const handleCreateGroup = async () => {
    if (!groupTitle.trim()) {
      toast("请先填写茶桌群聊名称", true);
      return;
    }
    setBusyAction(true);
    try {
      const room = await createTeaGroup(groupTitle.trim(), pickedMembers);
      setGroupTitle("");
      setPickedMembers([]);
      toast(`已创建端到端加密群聊「${room.title}」`);
    } catch {
      toast("创建群聊失败", true);
    } finally {
      setBusyAction(false);
    }
  };

  const toggleMember = (id: string) => {
    setPickedMembers((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const handleCopyVaultKey = async () => {
    if (!state.vaultSyncKey) return;
    try {
      await navigator.clipboard.writeText(state.vaultSyncKey);
      toast("已复制多端同步密钥，请在另一台设备的安全核验中粘贴解锁");
    } catch {
      toast("请点击显示后手动复制同步密钥", true);
    }
  };

  const handleApplyVaultKey = async () => {
    const clean = vaultKeyInput.trim();
    if (clean.length < 8) {
      toast("同步密钥或口令至少需要 8 个字符", true);
      return;
    }
    setVaultKeyBusy(true);
    try {
      await applyTeaVaultSyncKey(clean);
      setVaultKeyInput("");
      toast(state.vaultLocked ? "多端加密密钥保险箱已解锁并同步" : "已用新同步密钥重新加密多端密钥保险箱");
    } catch {
      toast("解锁或更新同步密钥失败", true);
    } finally {
      setVaultKeyBusy(false);
    }
  };

  const handleRegenerateVaultKey = async () => {
    setVaultKeyBusy(true);
    try {
      await regenerateTeaVaultSyncKey();
      setRevealVaultKey(true);
      toast("已生成新的 256 位随机同步密钥并重新加密云端保险箱");
    } catch {
      toast("重新生成同步密钥失败", true);
    } finally {
      setVaultKeyBusy(false);
    }
  };

  return (
    <>
      {/* Modal 1: 15-Minute Ephemeral Single-Use Invite */}
      <PocketModal
        open={state.inviteModalOpen}
        onOpenChange={(open) => {
          if (!open) closeTeaInviteModal();
        }}
        title={state.inviteModalKind === "group" ? "邀请茶友加入群聊" : "邀请茶友加入茶会"}
        subtitle="每次仅生成 15 分钟内单次有效的临时链接，绝不保留永久入口"
        width={448}
      >
        <div className="stack" data-testid="tea-invite-modal">
          <div className="tea-invite-ticket">
            <img className="tea-invite-av" src={selfAvatarSrc} alt={selfName} />
            <div style={{ fontSize: 14, fontWeight: 750 }}>
              {selfName} 邀你喝杯茶
            </div>
            <div style={{ fontSize: 12, color: "var(--muted)" }}>
              握手密钥仅保存在链接锚点中，不会上传到中继日志
            </div>
            <div className="tea-invite-url">
              <span className="truncate" data-testid="tea-invite-url-text">
                {state.activeInvite ? state.activeInvite.url : "正在生成临时加密链接…"}
              </span>
              <span
                className="num"
                data-testid="tea-invite-countdown"
                style={{ fontWeight: 700, color: "var(--tea-rose)", flexShrink: 0 }}
              >
                {state.activeInvite ? formatTeaCountdown(state.activeInvite.invite.expiresAt, now) : "15:00"}
              </span>
            </div>
            <div className="tea-invite-pills">
              <span className="tea-invite-pill">单次有效</span>
              <span className="tea-invite-pill">15 分钟自动过期</span>
              <span className="tea-invite-pill">端到端加密握手</span>
            </div>
          </div>

          <div className="row">
            <PocketButton
              variant="primary"
              style={{ flex: 1 }}
              data-testid="tea-copy-invite-btn"
              disabled={!state.activeInvite}
              onClick={() => void handleCopyInvite()}
            >
              <Copy size={13} />
              <span>复制临时链接</span>
            </PocketButton>
            <PocketButton
              variant="ghost"
              data-testid="tea-rotate-invite-btn"
              disabled={busyAction}
              onClick={() => void handleRotate()}
            >
              <RefreshCw size={13} />
              <span>换新链接</span>
            </PocketButton>
          </div>

          <div style={{ borderTop: "1px solid var(--divider)", paddingTop: 12 }} className="stack">
            <div style={{ fontSize: 12, fontWeight: 650, color: "var(--muted)" }}>
              收到好友发来的临时链接？粘贴核验后添加
            </div>
            <div className="row">
              <PocketInput
                data-testid="tea-paste-invite-input"
                value={pasteLink}
                onChange={(e) => setPasteLink(e.target.value)}
                placeholder="粘贴 herdr://tea/invite/...#k=... 链接"
              />
              <PocketButton
                variant="soft"
                data-testid="tea-preview-invite-btn"
                disabled={!pasteLink.trim() || busyAction}
                onClick={() => void handlePreviewPasted()}
              >
                校验
              </PocketButton>
            </div>
            {state.isDemoMode ? (
              <PocketButton
                variant="ghost"
                data-testid="tea-demo-incoming-invite-btn"
                disabled={busyAction}
                onClick={() => void handleDemoIncoming()}
              >
                模拟对方发来邀请（查看添加确认窗）
              </PocketButton>
            ) : null}
          </div>
        </div>
      </PocketModal>

      {/* Modal 2: Confirm Incoming Invite */}
      <PocketModal
        open={Boolean(state.confirmInvite)}
        onOpenChange={(open) => {
          if (!open) dismissPendingTeaInvite();
        }}
        title={state.confirmInvite?.preview.kind === "group" ? "确认加入群聊" : "确认添加茶友"}
        width={420}
      >
        {state.confirmInvite ? (
          <div className="stack" style={{ alignItems: "center", textAlign: "center" }} data-testid="tea-confirm-invite-modal">
            <img
              className="tea-invite-av"
              src={resolveTeaAvatarSrc(state.confirmInvite.preview.creator.avatarId)}
              alt={state.confirmInvite.preview.creator.displayName}
            />
            <div>
              <div style={{ fontSize: 16, fontWeight: 750 }}>
                {state.confirmInvite.preview.creator.displayName}
              </div>
              <div style={{ fontSize: 12, color: "var(--muted)", marginTop: 3 }}>
                {state.confirmInvite.preview.kind === "group"
                  ? `邀请你加入加密群聊「${state.confirmInvite.preview.roomTitle || "茶桌群聊"}」`
                  : "通过 15 分钟临时邀请链接发起端到端握手"}
              </div>
            </div>
            <div className="tea-fp-box" style={{ textAlign: "left" }}>
              <div style={{ fontSize: 11, color: "var(--faint)" }}>双向公钥安全指纹（核对无误后加入）</div>
              <div className="tea-fp-code" data-testid="tea-confirm-fingerprint">
                {state.confirmInvite.pairwiseFingerprint}
              </div>
              <div style={{ fontSize: 11, color: "var(--mint-text)" }}>
                确认后原临时链接立即作废 · 中继零知识转发
              </div>
            </div>
            <div className="row" style={{ width: "100%" }}>
              <PocketButton variant="ghost" style={{ flex: 1 }} onClick={dismissPendingTeaInvite}>
                忽略
              </PocketButton>
              <PocketButton
                variant="primary"
                style={{ flex: 1 }}
                data-testid="tea-accept-invite-btn"
                disabled={busyAction}
                onClick={() => void handleAcceptInvite()}
              >
                {state.confirmInvite.preview.kind === "group" ? "确认加入群聊" : "确认加入茶会"}
              </PocketButton>
            </div>
          </div>
        ) : null}
      </PocketModal>

      {/* Modal 3: Create Group Chat */}
      <PocketModal
        open={state.createGroupOpen}
        onOpenChange={setTeaCreateGroupOpen}
        title="新建茶桌群聊"
        subtitle="群聊采用发送者密钥端到端加密，离群后自动轮换新纪元密钥"
        width={436}
      >
        <div className="stack" data-testid="tea-create-group-modal">
          <PocketInput
            data-testid="tea-group-title-input"
            value={groupTitle}
            onChange={(e) => setGroupTitle(e.target.value)}
            placeholder="给茶桌起个名字，例如：周五发版茶桌"
          />
          <div style={{ fontSize: 12, fontWeight: 650, color: "var(--muted)" }}>
            选择首批加入的茶友（已选 {pickedMembers.length} 位）
          </div>
          <div className="tea-member-pick-list">
            {state.peers.map((peer) => {
              const checked = pickedMembers.includes(peer.peerIdentityId);
              return (
                <div
                  key={peer.peerIdentityId}
                  className="tea-member-pick-row"
                  data-testid={`tea-pick-member-${peer.peerIdentityId}`}
                  onClick={() => toggleMember(peer.peerIdentityId)}
                >
                  <PocketCheckbox
                    checked={checked}
                    onCheckedChange={() => toggleMember(peer.peerIdentityId)}
                    ariaLabel={`选择 ${peer.displayName}`}
                  />
                  <img
                    className="tea-msg-av"
                    src={resolveTeaAvatarSrc(peer.avatarId)}
                    alt={peer.displayName}
                  />
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div className="truncate" style={{ fontSize: 13, fontWeight: 650 }}>{peer.displayName}</div>
                    <div className="mono truncate" style={{ fontSize: 10.5, color: "var(--faint)" }}>
                      {peer.fingerprint}
                    </div>
                  </div>
                </div>
              );
            })}
            {state.peers.length === 0 ? (
              <div className="faint" style={{ padding: "8px 0" }}>暂无茶友，也可以先创建空群再生成入群邀请链接</div>
            ) : null}
          </div>
          <div className="row" style={{ justifyContent: "flex-end" }}>
            <PocketButton variant="ghost" onClick={() => setTeaCreateGroupOpen(false)}>取消</PocketButton>
            <PocketButton
              variant="primary"
              data-testid="tea-create-group-submit-btn"
              disabled={!groupTitle.trim() || busyAction}
              onClick={() => void handleCreateGroup()}
            >
              创建加密群聊
            </PocketButton>
          </div>
        </div>
      </PocketModal>

      {/* Modal 4: E2EE Fingerprint & Architecture Verification */}
      <PocketModal
        open={state.e2eeModalOpen}
        onOpenChange={setTeaE2eeModalOpen}
        title="茶会端到端加密"
        width={436}
      >
        <div className="stack" data-testid="tea-e2ee-modal">
          <div style={{ fontSize: 12.5, color: "var(--muted)", lineHeight: 1.6 }}>
            茶会里每条 1 对 1 私聊与茶桌群聊消息均在设备端本地加密封包并签名，中继仅透传密文信封，无法读取正文或伪造身份。同一账号的桌面端与移动端共享加密密钥保险箱，自动解密对齐。
          </div>
          <div className="tea-fp-box">
            <div style={{ fontSize: 11, color: "var(--faint)" }}>本机身份公钥指纹（Ed25519 + X25519）</div>
            <div className="tea-fp-code" data-testid="tea-own-fingerprint">
              {state.identity?.fingerprint ?? "初始化中…"}
            </div>
          </div>
          {activePeerSas && activeRoom ? (
            <div className="tea-fp-box">
              <div style={{ fontSize: 11, color: "var(--faint)" }}>
                与「{activeRoom.title}」的双向安全核验码（双方核对一致）
              </div>
              <div className="tea-fp-code">{activePeerSas}</div>
            </div>
          ) : null}

          <div className="tea-fp-box" data-testid="tea-vault-sync-section">
            <div className="row" style={{ justifyContent: "space-between", alignItems: "center" }}>
              <div style={{ fontSize: 11.5, fontWeight: 700, color: "var(--ink)", display: "flex", alignItems: "center", gap: 5 }}>
                <KeyRound size={12} />
                <span>多端同步密钥（零知识加密库）</span>
              </div>
              {!state.vaultLocked && state.vaultSyncKey ? (
                <div className="row" style={{ gap: 4 }}>
                  <PocketButton
                    size="sm"
                    variant="ghost"
                    data-testid="tea-toggle-vault-key-btn"
                    onClick={() => setRevealVaultKey((v) => !v)}
                  >
                    {revealVaultKey ? <EyeOff size={12} /> : <Eye size={12} />}
                    <span>{revealVaultKey ? "隐藏" : "显示"}</span>
                  </PocketButton>
                  <PocketButton
                    size="sm"
                    variant="soft"
                    data-testid="tea-copy-vault-key-btn"
                    onClick={() => void handleCopyVaultKey()}
                  >
                    <Copy size={12} />
                    <span>复制</span>
                  </PocketButton>
                </div>
              ) : null}
            </div>
            <div style={{ fontSize: 11.5, color: "var(--muted)", lineHeight: 1.5 }}>
              {state.isDemoMode
                ? "当前处于本地演示模式，仅在内存中生成临时随机密钥；连接个人中继后会使用本机 256 位随机同步密钥或自定义口令经 100,000 次 PBKDF2 加密后同步。"
                : "同步密钥仅保存在本机并经 100,000 次 PBKDF2-HMAC-SHA256 派生后加密上传，中继服务器无法读取私钥。"}
            </div>
            {!state.vaultLocked && state.vaultSyncKey ? (
              <div
                className="mono"
                data-testid="tea-vault-key-display"
                style={{
                  fontSize: 11.5,
                  padding: "6px 8px",
                  borderRadius: 8,
                  background: "var(--surface)",
                  border: "1px solid var(--line-soft)",
                  wordBreak: "break-all",
                  userSelect: revealVaultKey ? "all" : "none",
                }}
              >
                {revealVaultKey ? state.vaultSyncKey : maskTeaVaultSyncKey(state.vaultSyncKey)}
              </div>
            ) : null}
            <div className="row" style={{ gap: 6 }}>
              <PocketInput
                type="password"
                data-testid="tea-vault-key-input"
                value={vaultKeyInput}
                onChange={(e) => setVaultKeyInput(e.target.value)}
                placeholder={
                  state.vaultLocked
                    ? "粘贴主设备的同步密钥或口令以解锁"
                    : "输入其他设备同步密钥或设置自定义口令（至少 8 位）"
                }
              />
              <PocketButton
                size="sm"
                variant="primary"
                data-testid="tea-apply-vault-key-btn"
                disabled={vaultKeyBusy || vaultKeyInput.trim().length < 8}
                onClick={() => void handleApplyVaultKey()}
              >
                {state.vaultLocked ? "解锁" : "应用"}
              </PocketButton>
            </div>
            {!state.vaultLocked && !state.isDemoMode ? (
              <div className="row" style={{ justifyContent: "flex-start" }}>
                <PocketButton
                  size="sm"
                  variant="ghost"
                  data-testid="tea-regen-vault-key-btn"
                  disabled={vaultKeyBusy}
                  onClick={() => void handleRegenerateVaultKey()}
                >
                  <RefreshCw size={11.5} />
                  <span>生成新的 256 位随机密钥</span>
                </PocketButton>
              </div>
            ) : null}
          </div>
          <svg
            viewBox="0 0 380 78"
            width="100%"
            height="78"
            style={{
              display: "block",
              borderRadius: 14,
              background: "var(--surface-2)",
              border: "1px solid var(--line-soft)",
            }}
            aria-label="端到端加密传输链路"
          >
            <rect x="14" y="18" width="88" height="42" rx="11" fill="var(--surface)" stroke="var(--divider)" />
            <text x="58" y="36" textAnchor="middle" fontSize="11" fontWeight="700" fill="var(--ink)">你的设备</text>
            <text x="58" y="50" textAnchor="middle" fontSize="9.5" fill="var(--faint)">本地签名加密</text>
            <path d="M108 39h34" stroke="var(--mint-text)" strokeWidth="1.8" strokeDasharray="3 3" />
            <rect x="146" y="18" width="88" height="42" rx="11" fill="var(--surface)" stroke="var(--divider)" />
            <text x="190" y="36" textAnchor="middle" fontSize="11" fontWeight="700" fill="var(--ink)">零知识中继</text>
            <text x="190" y="50" textAnchor="middle" fontSize="9.5" fill="var(--faint)">仅透传密文</text>
            <path d="M238 39h34" stroke="var(--mint-text)" strokeWidth="1.8" strokeDasharray="3 3" />
            <rect x="278" y="18" width="88" height="42" rx="11" fill="var(--surface)" stroke="var(--divider)" />
            <text x="322" y="36" textAnchor="middle" fontSize="11" fontWeight="700" fill="var(--ink)">茶友设备</text>
            <text x="322" y="50" textAnchor="middle" fontSize="9.5" fill="var(--faint)">本地验签解密</text>
          </svg>
          <div className="row" style={{ justifyContent: "flex-end" }}>
            <PocketButton variant="primary" onClick={() => setTeaE2eeModalOpen(false)}>我知道了</PocketButton>
          </div>
        </div>
      </PocketModal>
    </>
  );
});
