import { memo, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronUp,
  Columns2,
  Copy,
  Eye,
  EyeOff,
  KeyRound,
  Link2,
  LogOut,
  Maximize2,
  MessageCircle,
  Minimize2,
  Pencil,
  Plus,
  RefreshCw,
  Sparkles,
  UserMinus,
  UserPlus,
  Users,
} from "lucide-react";
import {
  TEA_MAX_BIO_LEN,
  TEA_MAX_SPECIALTIES,
  TEA_MAX_STATUS_LEN,
  TEA_MAX_TITLE_LEN,
  TEA_SPECIALTY_PRESETS,
  TEA_STATUS_PRESETS,
  extractTeaRelayHostname,
  formatTeaVaultSummary,
  isSameTeaRelayBaseUrl,
  normalizeTeaSpecialties,
  type TeaDecryptedMessage,
  type TeaPeerView,
  type TeaPublicIdentity,
  type TeaRoomSummary,
} from "@herdr-pocket/protocol";
import { assistantAvatarStore } from "../lib/assistantAvatarStore";
import { settingsStore } from "../lib/store";
import {
  acceptPendingTeaInvite,
  applyTeaVaultSyncKey,
  clearIncomingTeaInviteError,
  closeTeaInviteModal,
  computeGroupMaxEpoch,
  acquireTeaSurfaceActive,
  createTeaGroup,
  dismissPendingTeaInvite,
  dismissTeaInviteEnablePrompt,
  enableTeaHouseAndPreviewInvite,
  ensureTeaHouseStarted,
  formatTeaClock,
  formatTeaCountdown,
  generateTeaInvite,
  isAssistantConsultMessage,
  leaveTeaRoom,
  maskTeaVaultSyncKey,
  openTeaInviteModal,
  openTeaSideThread,
  previewTeaInviteLink,
  regenerateTeaVaultSyncKey,
  removeTeaPeer,
  resetAndInitTeaHouse,
  resolveTeaAnimatedAvatarSrc,
  resolveTeaAvatarSrc,
  resolveTeaSelfAvatar,
  resolveTeaSelfName,
  rotateTeaInvite,
  saveTeaFederationHubUrl,
  selectPinnedTeaPeers,
  selectTeaFullRoom,
  sendTeaMessage,
  setTeaCreateGroupOpen,
  setTeaE2eeModalOpen,
  setTeaResetConfirmOpen,
  setTeaRosterFilter,
  setTeaSideSubView,
  teaHouseStore,
  toggleTeaSideExpanded,
  triggerDemoIncomingTeaInvite,
  updateTeaProfile,
  type TeaRosterFilter,
  type TeaSideSubView,
} from "../lib/teaHouse";
import {
  PocketButton,
  PocketCheckbox,
  PocketIconButton,
  PocketInput,
  PocketModal,
  useToast,
} from "./PocketUI";

function useTeaSelfAvatars(): {
  staticSrc: string;
  animatedSrc: string;
  avatarId: string;
  sourceKind: "live-diy" | "custom" | "official";
} {
  const avatarState = assistantAvatarStore.use((s) => s);
  return useMemo(() => {
    const staticRes = resolveTeaSelfAvatar(avatarState, { animated: false });
    const animatedRes = resolveTeaSelfAvatar(avatarState, { animated: true });
    return {
      staticSrc: staticRes.src,
      animatedSrc: animatedRes.src,
      avatarId: staticRes.avatarId,
      sourceKind: staticRes.sourceKind,
    };
  }, [avatarState]);
}

/** Interactive pure-white avatar medallion with breathing halo & click-to-flash pulse. */
function PulsingAvatar({
  src,
  alt,
  size = 34,
  live = false,
  className = "",
  testId,
  avatarId,
  avatarKind,
}: {
  src: string;
  alt: string;
  size?: number;
  live?: boolean;
  className?: string;
  testId?: string;
  avatarId?: string;
  avatarKind?: "live-diy" | "custom" | "official";
}) {
  const [flashing, setFlashing] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  const triggerFlash = () => {
    setFlashing(false);
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    requestAnimationFrame(() => {
      setFlashing(true);
      timerRef.current = window.setTimeout(() => {
        setFlashing(false);
        timerRef.current = null;
      }, 540);
    });
  };

  return (
    <button
      type="button"
      className={`tea-av-pulse${live ? " is-live" : ""}${flashing ? " is-flash" : ""}${className ? ` ${className}` : ""}`}
      style={{ width: size, height: size }}
      title="点击触发头像光晕脉冲"
      aria-label={alt}
      data-testid={testId}
      data-avatar-id={avatarId}
      data-avatar-kind={avatarKind}
      onClick={triggerFlash}
    >
      <img src={src} alt={alt} data-avatar-id={avatarId} data-avatar-kind={avatarKind} />
    </button>
  );
}

function RoomAvatar({
  room,
  selfIdentityId,
  selfAvatarSrc,
  animated = false,
}: {
  room: TeaRoomSummary;
  selfIdentityId?: string | null;
  selfAvatarSrc?: string;
  animated?: boolean;
}) {
  if (room.kind === "group") {
    const members = room.members.filter((m) => m.leftAt === null).slice(0, 4);
    return (
      <div className="tea-group-cluster" aria-hidden="true">
        {members.map((m) => (
          <img
            key={m.identityId}
            src={m.identityId === selfIdentityId && selfAvatarSrc ? selfAvatarSrc : resolveTeaAvatarSrc(m.avatarId)}
            alt={m.displayName}
          />
        ))}
      </div>
    );
  }
  const peer = room.members.find((m) => m.identityId !== selfIdentityId) ?? room.members[0];
  const src = animated ? resolveTeaAnimatedAvatarSrc(peer?.avatarId) : resolveTeaAvatarSrc(peer?.avatarId);
  return <img className="tea-roster-av" src={src} alt={room.title} />;
}

function formatProfileSpecialtyLine(
  profile: Pick<TeaPublicIdentity, "specialties" | "bio" | "statusText"> | null | undefined,
  fallback = "点右上角编辑，补充擅长方向与简介",
): string {
  if (!profile) return fallback;
  if (profile.specialties && profile.specialties.length > 0) {
    return profile.specialties.join(" · ");
  }
  if (profile.bio?.trim()) return profile.bio.trim();
  if (profile.statusText?.trim()) return profile.statusText.trim();
  return fallback;
}

function resolveRoomSubtitle(
  room: TeaRoomSummary,
  selfId: string | null | undefined,
  peers: readonly TeaPeerView[],
): string {
  if (room.kind === "group") {
    const activeCount = room.members.filter((m) => m.leftAt === null).length;
    return `${activeCount} 位成员 · 群聊`;
  }
  const member = room.members.find((m) => m.identityId !== selfId);
  const peerView = member ? peers.find((p) => p.peerIdentityId === member.identityId) : undefined;
  if (peerView?.specialties && peerView.specialties.length > 0) {
    return peerView.specialties.join(" · ");
  }
  if (peerView?.statusText) return peerView.statusText;
  if (peerView?.bio) return peerView.bio;
  return "茶话会好友";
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
          <MessageCircle size={17} />
          <div style={{ fontSize: 12 }}>打个招呼吧，你和对方的小羊都能在这里聊</div>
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
        if (m.verified && isAssistantConsultMessage(m.text)) {
          return (
            <div key={m.msgId} className="tea-whisper-row" data-testid="tea-assistant-consult-row">
              <div className="tea-whisper-card">
                <div className="tea-whisper-hd">
                  <Sparkles size={12} aria-hidden="true" />
                  <span>{senderLabel} · 助理协作记录</span>
                  <span>·</span>
                  <span className="num">{formatTeaClock(m.createdAt)}</span>
                </div>
                <div className="tea-whisper-body">{m.text}</div>
              </div>
            </div>
          );
        }
        return (
          <div key={m.msgId} className={`tea-msg${isSelf ? " is-self" : ""}`} data-testid="tea-message-row">
            <img className="tea-msg-av" src={avSrc} alt={senderLabel} />
            <div className="tea-msg-col">
              <div className="tea-msg-meta">
                <span>{senderLabel}</span>
                <span>·</span>
                <span className="num">{formatTeaClock(m.createdAt)}</span>
              </div>
              <div className="tea-bubble">
                {m.verified ? m.text : "（这条消息暂不可读）"}
              </div>
            </div>
          </div>
        );
      })}
      <div ref={endRef} />
    </div>
  );
}

export function TeaAccountEditor({
  identity,
  onDone,
}: {
  identity: TeaPublicIdentity | null;
  onDone: () => void;
}) {
  const toast = useToast();
  const selfAvatar = useTeaSelfAvatars();
  const [nameDraft, setNameDraft] = useState(() => resolveTeaSelfName(identity));
  const [statusDraft, setStatusDraft] = useState(() => identity?.statusText ?? "");
  const [specialtiesDraft, setSpecialtiesDraft] = useState<string[]>(() => identity?.specialties ?? []);
  const [specialtyInput, setSpecialtyInput] = useState("");
  const [bioDraft, setBioDraft] = useState(() => identity?.bio ?? "");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!identity) return;
    setNameDraft(resolveTeaSelfName(identity));
    setStatusDraft(identity.statusText ?? "");
    setSpecialtiesDraft(identity.specialties ?? []);
    setBioDraft(identity.bio ?? "");
  }, [identity?.identityId]);

  const toggleSpecialty = (tag: string) => {
    setSpecialtiesDraft((prev) => {
      if (prev.includes(tag)) return prev.filter((item) => item !== tag);
      if (prev.length >= TEA_MAX_SPECIALTIES) return prev;
      return [...prev, tag];
    });
  };

  const addCustomSpecialty = () => {
    const merged = normalizeTeaSpecialties([...specialtiesDraft, specialtyInput]) ?? specialtiesDraft;
    setSpecialtiesDraft(merged);
    setSpecialtyInput("");
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanName = nameDraft.trim();
    if (!cleanName) {
      toast("显示名称不能为空", true);
      return;
    }
    const finalSpecialties = specialtyInput.trim()
      ? (normalizeTeaSpecialties([...specialtiesDraft, specialtyInput]) ?? specialtiesDraft)
      : specialtiesDraft;
    setSaving(true);
    try {
      await updateTeaProfile({
        displayName: cleanName,
        statusText: statusDraft.trim(),
        specialties: finalSpecialties,
        bio: bioDraft.trim(),
      });
      setSpecialtyInput("");
      toast("名片资料已保存并同步");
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
        <label className="tea-field-label" htmlFor="tea-profile-name-field">显示名称</label>
        <PocketInput
          id="tea-profile-name-field"
          data-testid="tea-profile-name-input"
          value={nameDraft}
          maxLength={TEA_MAX_TITLE_LEN}
          onChange={(e) => setNameDraft(e.target.value)}
          placeholder="输入茶话会昵称"
        />
      </div>

      <div className="tea-field">
        <label className="tea-field-label" htmlFor="tea-profile-status-field">个人状态</label>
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
        <label className="tea-field-label" htmlFor="tea-profile-specialty-field">擅长方向（方便好友助理按领域请教）</label>
        <div className="tea-preset-chips">
          {TEA_SPECIALTY_PRESETS.map((preset) => (
            <button
              key={preset}
              type="button"
              className={`tea-preset-chip${specialtiesDraft.includes(preset) ? " is-active" : ""}`}
              data-testid={`tea-specialty-preset-${preset}`}
              onClick={() => toggleSpecialty(preset)}
            >
              {preset}
            </button>
          ))}
        </div>
        <div className="row" style={{ gap: 5 }}>
          <PocketInput
            id="tea-profile-specialty-field"
            data-testid="tea-profile-specialty-input"
            value={specialtyInput}
            onChange={(e) => setSpecialtyInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && specialtyInput.trim()) {
                e.preventDefault();
                addCustomSpecialty();
              }
            }}
            placeholder="补充擅长标签，例如：Linux 打包"
          />
          <PocketButton
            size="sm"
            variant="soft"
            type="button"
            disabled={!specialtyInput.trim() || specialtiesDraft.length >= TEA_MAX_SPECIALTIES}
            onClick={addCustomSpecialty}
          >
            添加
          </PocketButton>
        </div>
      </div>

      <div className="tea-field">
        <label className="tea-field-label" htmlFor="tea-profile-bio-field">名片简介</label>
        <PocketInput
          id="tea-profile-bio-field"
          data-testid="tea-profile-bio-input"
          value={bioDraft}
          maxLength={TEA_MAX_BIO_LEN}
          onChange={(e) => setBioDraft(e.target.value)}
          placeholder="一句话介绍你和助理擅长什么"
        />
      </div>

      <div className="tea-field">
        <span className="tea-field-label">头像</span>
        <div className="tea-avatar-sync-row" data-testid="tea-profile-avatar-synced">
          <span className="tea-av-plate" style={{ width: 34, height: 34 }}>
            <img
              src={selfAvatar.staticSrc}
              alt="当前同步的私人助理头像"
              data-testid="tea-profile-avatar-synced-img"
              data-avatar-id={selfAvatar.avatarId}
              data-avatar-kind={selfAvatar.sourceKind}
            />
          </span>
          <div className="tea-avatar-sync-copy">
            <div className="tea-avatar-sync-title">已自动同步你的私人助理头像</div>
            <div className="tea-avatar-sync-hint">在「助理外观」中修改即可全局生效</div>
          </div>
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
  selfAvatarSrc,
  onInviteGroup,
  onLeaveGroup,
}: {
  room: TeaRoomSummary;
  selfIdentityId?: string | null;
  selfAvatarSrc?: string;
  onInviteGroup: () => void;
  onLeaveGroup: () => void;
}) {
  const activeMembers = room.members.filter((m) => m.leftAt === null);
  return (
    <div className="tea-group-members-drawer" data-testid="tea-side-group-members">
      <div className="tea-group-members-hd">
        <span>群成员（{activeMembers.length}）</span>
        <span className="tea-epoch-badge">群聊</span>
      </div>
      <div className="tea-group-members-list">
        {activeMembers.map((m) => (
          <div key={m.identityId} className="tea-group-member-row">
            <img
              className="tea-msg-av"
              src={m.identityId === selfIdentityId && selfAvatarSrc ? selfAvatarSrc : resolveTeaAvatarSrc(m.avatarId)}
              alt={m.displayName}
            />
            <div style={{ flex: 1, minWidth: 0 }}>
              <div className="truncate" style={{ fontSize: 12, fontWeight: 620 }}>
                {m.displayName}
                {m.identityId === selfIdentityId ? "（我）" : ""}
              </div>
              {m.specialties?.length || m.bio ? (
                <div className="truncate" style={{ fontSize: 10.5, color: "var(--tea-faint)" }}>
                  {m.specialties?.length ? m.specialties.join(" · ") : m.bio}
                </div>
              ) : null}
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
          <span>退出群聊</span>
        </PocketButton>
      </div>
    </div>
  );
}

/**
 * Phone-proportioned Tea Circle Side Companion Panel mounted inside `#assistant-profile`.
 * Supports single-column phone proportion (396px) and 1-click two-column split (640px),
 * plus seamless expansion to the full-stage 4th topbar tab.
 */
export const TeaHouseSideCardPanel = memo(function TeaHouseSideCardPanel({
  onExpandFull,
}: {
  onExpandFull: () => void;
}) {
  const toast = useToast();
  const state = teaHouseStore.use((s) => s);
  const assistantCustomName = assistantAvatarStore.use((s) => s.customName);
  const deviceName = settingsStore.use((s) => s.deviceName);
  const vaultSummary = useMemo(() => formatTeaVaultSummary(state.vaultMeta), [state.vaultMeta]);
  const selfName = resolveTeaSelfName(state.identity, {
    vaultLocked: state.vaultLocked,
    hasSocialData: !vaultSummary.isEmptyShell,
    assistantCustomName,
    deviceName,
  });
  const selfAvatar = useTeaSelfAvatars();
  const selfAvatarSrc = selfAvatar.staticSrc;
  const selfAnimatedSrc = selfAvatar.animatedSrc;

  const [editingProfile, setEditingProfile] = useState(false);
  const [vaultExpanded, setVaultExpanded] = useState(false);
  const [revealVaultKey, setRevealVaultKey] = useState(false);
  const [vaultKeyInput, setVaultKeyInput] = useState("");
  const [vaultBusy, setVaultBusy] = useState(false);
  const [oneClickBusy, setOneClickBusy] = useState(false);

  const [inviteBusy, setInviteBusy] = useState(false);
  const [pasteLink, setPasteLink] = useState("");
  const [now, setNow] = useState(() => Date.now());

  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [membersOpen, setMembersOpen] = useState(false);
  const [confirmUnlinkPeerId, setConfirmUnlinkPeerId] = useState<string | null>(null);
  const [unlinking, setUnlinking] = useState(false);

  useEffect(() => {
    void ensureTeaHouseStarted().catch(() => {});
    return acquireTeaSurfaceActive("side");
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
    setConfirmUnlinkPeerId(null);
  }, [state.sideThreadRoomId]);

  const threadRoom = state.sideThreadRoomId
    ? state.rooms.find((r) => r.id === state.sideThreadRoomId) ?? null
    : state.sideExpanded
      ? state.rooms.find((r) => r.id === state.activeRoomId) ?? state.rooms[0] ?? null
      : null;

  const dmRooms = useMemo(() => state.rooms.filter((r) => r.kind === "dm"), [state.rooms]);
  const groupRooms = useMemo(() => state.rooms.filter((r) => r.kind === "group"), [state.rooms]);

  const peerById = useMemo(() => {
    const map = new Map<string, TeaPeerView>();
    for (const p of state.peers) map.set(p.peerIdentityId, p);
    return map;
  }, [state.peers]);

  const activeInviteValid = Boolean(state.activeInvite && state.activeInvite.invite.expiresAt > now);
  const subView: TeaSideSubView = state.sideSubView;
  const wideSplit = !state.vaultLocked && state.sideExpanded && subView === "chats";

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
      toast(state.vaultLocked ? "多端同步已解锁" : "已更新多端同步密钥");
    } catch {
      toast("同步密钥校验失败，请核对后重试", true);
    } finally {
      setVaultBusy(false);
    }
  };

  const handleSideOneClickInit = async () => {
    setOneClickBusy(true);
    try {
      await resetAndInitTeaHouse();
      toast("茶话会已初始化，现在可以邀请好友了");
    } catch {
      toast("初始化失败，请稍后重试", true);
    } finally {
      setOneClickBusy(false);
    }
  };

  const handleGenerateInvite = async () => {
    setInviteBusy(true);
    try {
      await generateTeaInvite("dm");
      toast("已生成 15 分钟单次邀请链接");
    } catch (err) {
      toast(err instanceof Error && err.message ? err.message : "生成邀请链接失败", true);
    } finally {
      setInviteBusy(false);
    }
  };

  const handleRotateInvite = async () => {
    setInviteBusy(true);
    try {
      await rotateTeaInvite();
      toast("已换发新的邀请链接");
    } catch (err) {
      toast(err instanceof Error && err.message ? err.message : "刷新邀请链接失败", true);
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
    } catch (err) {
      toast(
        err instanceof Error && err.message ? err.message : "邀请链接无效或已过期，请核对完整链接",
        true,
      );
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
      toast("发送消息失败，请稍后重试", true);
      setDraft(text);
    } finally {
      setSending(false);
    }
  };

  const handleLeaveSideGroup = async () => {
    if (!threadRoom || threadRoom.kind !== "group") return;
    try {
      await leaveTeaRoom(threadRoom.id);
      toast("已退出群聊");
    } catch {
      toast("退出群聊失败", true);
    }
  };

  const handleUnlinkPeer = async (peerId: string, peerName: string) => {
    setUnlinking(true);
    try {
      await removeTeaPeer(peerId);
      setConfirmUnlinkPeerId(null);
      toast(`已与 ${peerName} 解除好友关系`);
    } catch {
      toast("解除好友失败，请稍后重试", true);
    } finally {
      setUnlinking(false);
    }
  };

  const threadPeerMember =
    threadRoom?.kind === "dm"
      ? threadRoom.members.find((m) => m.identityId !== state.identity?.identityId)
      : undefined;

  const renderThreadColumn = (room: TeaRoomSummary | null, showBackBtn: boolean) => {
    if (!room) {
      return (
        <div className="tea-thread-col" data-testid="tea-side-thread-empty">
          <div className="tea-empty-box">
            <MessageCircle size={20} />
            <div style={{ fontSize: 13, fontWeight: 650, color: "var(--tea-ink)" }}>选择左侧会话开始聊天</div>
            <div style={{ fontSize: 12 }}>确认添加好友后，双方和各自的助理都可以在这里互通。</div>
          </div>
        </div>
      );
    }
    const peerMember =
      room.kind === "dm" ? room.members.find((m) => m.identityId !== state.identity?.identityId) : undefined;
    const peerAvatarAnimated = resolveTeaAnimatedAvatarSrc(peerMember?.avatarId);

    return (
      <div className="tea-side-thread" data-testid="tea-side-thread">
        <div className="tea-side-thread-hd">
          {showBackBtn ? (
            <PocketIconButton
              size="sm"
              tooltip="返回列表"
              data-testid="tea-side-thread-back-btn"
              onClick={() => openTeaSideThread(null)}
            >
              <ArrowLeft size={14} />
            </PocketIconButton>
          ) : null}
          {room.kind === "dm" ? (
            <PulsingAvatar src={peerAvatarAnimated} alt={room.title} size={32} live />
          ) : (
            <RoomAvatar room={room} selfIdentityId={state.identity?.identityId} selfAvatarSrc={selfAvatarSrc} />
          )}
          <div style={{ flex: 1, minWidth: 0 }}>
            <div className="truncate" style={{ fontSize: 13, fontWeight: 700, color: "var(--tea-ink)" }}>
              {room.title}
            </div>
            <div className="truncate" style={{ fontSize: 11, color: "var(--tea-muted)" }}>
              {resolveRoomSubtitle(room, state.identity?.identityId, state.peers)}
            </div>
          </div>
          {room.kind === "group" ? (
            <PocketIconButton
              size="sm"
              tooltip="群成员"
              active={membersOpen}
              data-testid="tea-side-group-members-toggle"
              onClick={() => setMembersOpen((v) => !v)}
            >
              <Users size={13} />
            </PocketIconButton>
          ) : peerMember ? (
            <PocketIconButton
              size="sm"
              tooltip="解除好友"
              active={confirmUnlinkPeerId === peerMember.identityId}
              data-testid="tea-side-unlink-peer-btn"
              onClick={() =>
                setConfirmUnlinkPeerId((cur) => (cur === peerMember.identityId ? null : peerMember.identityId))
              }
            >
              <UserMinus size={13} />
            </PocketIconButton>
          ) : null}
          <PocketIconButton
            size="sm"
            tooltip="展开全屏茶话会"
            data-testid="tea-side-expand-full-btn"
            onClick={() => {
              selectTeaFullRoom(room.id);
              onExpandFull();
            }}
          >
            <Maximize2 size={13} />
          </PocketIconButton>
        </div>

        {room.kind === "dm" && peerMember && confirmUnlinkPeerId === peerMember.identityId ? (
          <div className="tea-inline-confirm-bar" data-testid="tea-side-unlink-confirm">
            <span className="truncate">解除与 {room.title} 的好友关系？</span>
            <div className="row" style={{ gap: 4, flexShrink: 0 }}>
              <PocketButton
                size="sm"
                variant="ghost"
                disabled={unlinking}
                onClick={() => setConfirmUnlinkPeerId(null)}
              >
                取消
              </PocketButton>
              <PocketButton
                size="sm"
                variant="primary"
                data-testid="tea-side-unlink-confirm-btn"
                disabled={unlinking}
                onClick={() => void handleUnlinkPeer(peerMember.identityId, room.title)}
              >
                确认解除
              </PocketButton>
            </div>
          </div>
        ) : null}

        {room.kind === "group" && membersOpen ? (
          <GroupMemberDrawer
            room={room}
            selfIdentityId={state.identity?.identityId}
            selfAvatarSrc={selfAvatarSrc}
            onInviteGroup={() =>
              void openTeaInviteModal("group", room.id).catch(() => toast("生成入群链接失败", true))
            }
            onLeaveGroup={() => void handleLeaveSideGroup()}
          />
        ) : null}

        <MessageList
          messages={state.messagesByRoom[room.id] ?? []}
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
            placeholder="发条消息给好友或对方小羊…"
            autoComplete="off"
          />
          <button
            type="submit"
            className="tea-side-send"
            data-testid="tea-side-send-btn"
            disabled={!draft.trim() || sending}
            aria-label="发送消息"
          >
            <ArrowUp size={14} />
          </button>
        </form>
      </div>
    );
  };

  // Single-column phone-companion drilled into a live thread
  if (!state.vaultLocked && !wideSplit && state.sideThreadRoomId && threadRoom) {
    return renderThreadColumn(threadRoom, true);
  }

  return (
    <div className={`tea-side-panel${wideSplit ? " is-wide" : ""}`} data-testid="tea-side-panel">
      {/* Top Companion Toolbar: Segmented Switcher (unlocked) or Locked Status + Full Expand */}
      <div className="tea-comp-toolbar" data-testid="tea-comp-toolbar">
        {!state.vaultLocked ? (
          <div className="tea-comp-seg" role="tablist" aria-label="茶话会视图">
            {(
              [
                ["chats", "消息"],
                ["contacts", "好友"],
                ["card", "名片"],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={subView === id}
                className={`tea-comp-seg-btn${subView === id ? " is-active" : ""}`}
                data-testid={`tea-comp-tab-${id}`}
                onClick={() => setTeaSideSubView(id)}
              >
                {label}
              </button>
            ))}
          </div>
        ) : (
          <span
            className="tea-section-title truncate"
            data-testid="tea-side-locked-toolbar-label"
          >
            <KeyRound size={12} />
            <span>{vaultSummary.isEmptyShell ? "待本机初始化" : "多端同步待解锁"}</span>
          </span>
        )}
        <div className="tea-comp-actions">
          {!state.vaultLocked ? (
            <>
              <PocketButton
                size="sm"
                variant="soft"
                className="tea-mini-action"
                data-testid="tea-side-toggle-wide-btn"
                onClick={toggleTeaSideExpanded}
              >
                <Columns2 size={12} />
                <span>{state.sideExpanded ? "收为单栏" : "展开双栏"}</span>
              </PocketButton>
              <PocketButton
                size="sm"
                variant="soft"
                className="tea-mini-action"
                data-testid="tea-side-quick-invite-btn"
                onClick={() => void openTeaInviteModal("dm").catch(() => toast("生成邀请链接失败", true))}
              >
                <Link2 size={12} />
                <span>发邀请</span>
              </PocketButton>
            </>
          ) : (
            <PocketButton
              size="sm"
              variant="soft"
              className="tea-mini-action"
              data-testid="tea-side-open-full-btn"
              onClick={onExpandFull}
            >
              <Maximize2 size={12} />
              <span>展开全屏</span>
            </PocketButton>
          )}
        </div>
      </div>

      <div className="tea-comp-body">
        <div className="tea-roster-col" data-testid="tea-side-roster-col">
          {/* Self Profile Strip (kept visible in chats & card views for instant identity clarity) */}
          <section
            className="tea-self-bar"
            data-testid="tea-type-card-account"
            aria-label="我的账号"
          >
            <div className="tea-self-bar-top">
              <PulsingAvatar
                src={selfAnimatedSrc}
                alt={selfName}
                size={38}
                live={subView === "card" && !state.vaultLocked}
                testId="tea-self-avatar-pulse-btn"
                avatarId={selfAvatar.avatarId}
                avatarKind={selfAvatar.sourceKind}
              />
              <div style={{ flex: 1, minWidth: 0 }}>
                <div className="tea-account-name-row">
                  <strong className="truncate" data-testid="tea-account-display-name">{selfName}</strong>
                  <span
                    className={`tea-online-dot${state.vaultLocked ? " is-pending" : ""}`}
                    aria-hidden="true"
                  />
                </div>
                <div className="tea-account-status truncate" data-testid="tea-account-status-text">
                  {state.vaultLocked
                    ? vaultSummary.isEmptyShell
                      ? "点下方按钮即可在本机启用"
                      : vaultSummary.deviceLabel
                        ? `已在 ${vaultSummary.deviceLabel} 初始化`
                        : "需同步密钥解锁或重新初始化"
                    : state.identity?.statusText || "暂未设置个人状态"}
                </div>
              </div>
              {!state.vaultLocked ? (
                <PocketButton
                  size="sm"
                  variant="ghost"
                  className="tea-mini-action"
                  data-testid="tea-account-edit-btn"
                  onClick={() => setEditingProfile((v) => !v)}
                >
                  <Pencil size={11} />
                  <span>{editingProfile ? "收起" : "编辑"}</span>
                </PocketButton>
              ) : null}
            </div>

            {editingProfile && !state.vaultLocked ? (
              <TeaAccountEditor
                identity={state.identity}
                onDone={() => setEditingProfile(false)}
              />
            ) : null}

            {!state.vaultLocked ? (
              <div className="tea-fp-strip" data-testid="tea-account-fingerprint">
                <span className="truncate">
                  {state.identity
                    ? formatProfileSpecialtyLine(state.identity, "编辑名片，展示你和助理的擅长方向")
                    : "正在准备茶话会名片…"}
                </span>
              </div>
            ) : null}

            {!state.vaultLocked && (subView === "card" || vaultExpanded) ? (
              <div className="tea-vault-box" data-testid="tea-side-vault-section">
                <div className="tea-vault-hd">
                  <button
                    type="button"
                    className="tea-vault-toggle"
                    data-testid="tea-side-vault-toggle-btn"
                    aria-expanded={vaultExpanded}
                    onClick={() => setVaultExpanded((v) => !v)}
                  >
                    <KeyRound size={11.5} />
                    <span>多端同步</span>
                    {vaultExpanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
                  </button>
                  <button
                    type="button"
                    className="tea-text-link"
                    data-testid="tea-side-e2ee-btn"
                    onClick={() => setTeaE2eeModalOpen(true)}
                  >
                    多端同步设置
                  </button>
                </div>

                {vaultExpanded ? (
                  <div className="tea-vault-body">
                    {state.vaultSyncKey ? (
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
                            onClick={() => void copyText(state.vaultSyncKey!, "已复制多端同步密钥")}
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
                        placeholder="跨设备导入密钥 / 口令"
                      />
                      <PocketButton
                        size="sm"
                        variant="primary"
                        data-testid="tea-side-apply-vault-key-btn"
                        disabled={vaultBusy || vaultKeyInput.trim().length < 8}
                        onClick={() => void handleApplyVaultKey()}
                      >
                        导入
                      </PocketButton>
                    </div>
                  </div>
                ) : null}
              </div>
            ) : !state.vaultLocked ? (
              <div className="tea-vault-box" data-testid="tea-side-vault-section">
                <div className="tea-vault-hd">
                  <button
                    type="button"
                    className="tea-vault-toggle"
                    data-testid="tea-side-vault-toggle-btn"
                    aria-expanded={false}
                    onClick={() => setVaultExpanded(true)}
                  >
                    <KeyRound size={11.5} />
                    <span>多端同步</span>
                    <ChevronDown size={12} />
                  </button>
                  <button
                    type="button"
                    className="tea-text-link"
                    data-testid="tea-side-e2ee-btn"
                    onClick={() => setTeaE2eeModalOpen(true)}
                  >
                    同步设置
                  </button>
                </div>
              </div>
            ) : null}
          </section>

          {state.vaultLocked ? (
            <section
              className="tea-side-init-card"
              data-testid="tea-side-init-card"
              data-init-mode={vaultSummary.isEmptyShell ? "empty-shell" : "has-data"}
            >
              <div className="tea-init-card-title">
                {vaultSummary.isEmptyShell ? "开启本机茶话会" : "多端同步待解锁"}
              </div>
              <div className="tea-init-summary" data-testid="tea-side-vault-meta-summary">
                {vaultSummary.summaryLine}
              </div>
              {vaultSummary.isEmptyShell ? (
                <>
                  <div className="tea-init-card-desc">
                    点一下即可在本机初始化茶话会，完成后就能直接邀请好友。
                  </div>
                  <PocketButton
                    size="sm"
                    variant="primary"
                    style={{ width: "100%" }}
                    data-testid="tea-side-one-click-init-btn"
                    disabled={oneClickBusy}
                    onClick={() => void handleSideOneClickInit()}
                  >
                    <Sparkles size={12} />
                    <span>{oneClickBusy ? "正在初始化…" : "一键初始化茶话会"}</span>
                  </PocketButton>
                  <button
                    type="button"
                    className="tea-text-link"
                    data-testid="tea-side-open-sync-key-btn"
                    onClick={() => setTeaE2eeModalOpen(true)}
                  >
                    或从已有设备输入同步密钥
                  </button>
                </>
              ) : (
                <>
                  <div className="tea-init-card-desc">
                    在原设备的茶话会设置里复制同步密钥即可解锁；不再需要旧数据时也可以重新初始化。
                  </div>
                  <PocketButton
                    size="sm"
                    variant="primary"
                    style={{ width: "100%" }}
                    data-testid="tea-side-unlock-sync-key-btn"
                    onClick={() => setTeaE2eeModalOpen(true)}
                  >
                    <KeyRound size={12} />
                    <span>输入多端同步密钥</span>
                  </PocketButton>
                  <PocketButton
                    size="sm"
                    variant="soft"
                    style={{ width: "100%" }}
                    data-testid="tea-side-reinit-local-btn"
                    onClick={() => setTeaResetConfirmOpen(true)}
                  >
                    <RefreshCw size={12} />
                    <span>在本机重新初始化</span>
                  </PocketButton>
                </>
              )}
            </section>
          ) : null}

          {/* Sub-view: Contacts Directory (`好友`) */}
          {!state.vaultLocked && subView === "contacts" ? (
            <section className="tea-list-section" data-testid="tea-side-contacts-view" aria-label="好友列表">
              <div className="tea-section-hd">
                <div className="tea-section-title">
                  <Users size={12} />
                  <span>好友列表</span>
                  <span className="tea-type-count num">{state.peers.length}</span>
                </div>
                <PocketButton
                  size="sm"
                  variant="soft"
                  className="tea-mini-action"
                  disabled={state.vaultLocked}
                  onClick={() => setTeaCreateGroupOpen(true)}
                >
                  <Plus size={11} />
                  <span>新建群聊</span>
                </PocketButton>
              </div>
              {state.peers.length === 0 ? (
                <div className="tea-type-empty">
                  <div>还没有已添加的好友</div>
                  <div className="faint">点一下「邀请好友」发个链接，对方打开 Herdr Pocket 就能加上你的小羊</div>
                  <PocketButton
                    size="sm"
                    variant="primary"
                    onClick={() => void openTeaInviteModal("dm").catch(() => toast("生成邀请链接失败", true))}
                  >
                    <Link2 size={12} />
                    <span>邀请好友</span>
                  </PocketButton>
                </div>
              ) : (
                <div className="tea-type-list">
                  {state.peers.map((peer) => {
                    const dm = dmRooms.find((r) => r.members.some((m) => m.identityId === peer.peerIdentityId));
                    const confirming = confirmUnlinkPeerId === peer.peerIdentityId;
                    return (
                      <div key={peer.peerIdentityId} className="tea-contact-row" data-testid="tea-contact-row">
                        <img className="tea-roster-av" src={resolveTeaAvatarSrc(peer.avatarId)} alt={peer.displayName} />
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div className="truncate" style={{ fontSize: 12.5, fontWeight: 650, color: "var(--tea-ink)" }}>
                            {peer.displayName}
                          </div>
                          <div className="truncate" style={{ fontSize: 11, color: "var(--tea-muted)" }}>
                            {formatProfileSpecialtyLine(peer, "茶话会好友")}
                          </div>
                        </div>
                        {confirming ? (
                          <div className="row" style={{ gap: 4, flexShrink: 0 }}>
                            <PocketButton
                              size="sm"
                              variant="ghost"
                              className="tea-mini-action"
                              disabled={unlinking}
                              onClick={() => setConfirmUnlinkPeerId(null)}
                            >
                              取消
                            </PocketButton>
                            <PocketButton
                              size="sm"
                              variant="primary"
                              className="tea-mini-action"
                              disabled={unlinking}
                              onClick={() => void handleUnlinkPeer(peer.peerIdentityId, peer.displayName)}
                            >
                              确认
                            </PocketButton>
                          </div>
                        ) : (
                          <div className="row" style={{ gap: 4, flexShrink: 0 }}>
                            <PocketButton
                              size="sm"
                              variant="soft"
                              className="tea-mini-action"
                              onClick={() => {
                                if (dm) openTeaSideThread(dm.id);
                              }}
                            >
                              发消息
                            </PocketButton>
                            <PocketIconButton
                              size="sm"
                              tooltip="解除好友"
                              onClick={() => setConfirmUnlinkPeerId(peer.peerIdentityId)}
                            >
                              <UserMinus size={12} />
                            </PocketIconButton>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          ) : null}

          {/* Sub-view: Chats (`消息` — unified hairline friends + groups list) */}
          {!state.vaultLocked && subView === "chats" ? (
            <>
              <section
                className="tea-list-section"
                data-testid="tea-type-card-dm"
                data-compat-label="茶友私聊"
                aria-label="好友消息"
              >
                <div className="tea-section-hd">
                  <div className="tea-section-title">
                    <MessageCircle size={12} />
                    <span>好友消息</span>
                    <span className="tea-type-count num">{dmRooms.length}</span>
                  </div>
                  <PocketIconButton
                    size="sm"
                    tooltip="展开全屏茶话会"
                    data-testid="tea-side-open-full-btn"
                    onClick={onExpandFull}
                  >
                    <Maximize2 size={12} />
                  </PocketIconButton>
                </div>

                {dmRooms.length === 0 ? (
                  <div className="tea-type-empty" data-testid="tea-dm-empty">
                    <div>还没有已添加的好友</div>
                    <div className="faint">点一下「邀请好友」发个链接，对方打开 Herdr Pocket 就能加上你的小羊</div>
                    <PocketButton
                      size="sm"
                      variant="primary"
                      data-testid="tea-dm-empty-jump-invite-btn"
                      onClick={() => void openTeaInviteModal("dm").catch(() => toast("生成邀请链接失败", true))}
                    >
                      <Link2 size={12} />
                      <span>邀请好友</span>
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
                      const isActive = threadRoom?.id === room.id;
                      const sub = last
                        ? last.verified
                          ? last.text
                          : "新消息"
                        : formatProfileSpecialtyLine(peerView, "打个招呼吧");
                      return (
                        <button
                          key={room.id}
                          type="button"
                          className={`tea-type-row${isActive ? " is-active" : ""}`}
                          data-testid="tea-side-dm-row"
                          data-room-id={room.id}
                          onClick={() => openTeaSideThread(room.id)}
                        >
                          <RoomAvatar room={room} selfIdentityId={state.identity?.identityId} />
                          <div className="tea-type-row-body">
                            <div className="tea-type-row-top">
                              <span className="tea-type-row-name truncate">{room.title}</span>
                              <span className="tea-type-row-time num">
                                {formatTeaClock(last?.createdAt ?? room.updatedAt)}
                              </span>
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

              <section
                className="tea-list-section"
                data-testid="tea-type-card-groups"
                data-compat-label="茶桌群聊"
                aria-label="群聊"
              >
                <div className="tea-section-hd">
                  <div className="tea-section-title">
                    <Users size={12} />
                    <span>群聊</span>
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
                    <span>新建群聊</span>
                  </PocketButton>
                </div>

                {groupRooms.length === 0 ? (
                  <div className="tea-type-empty" data-testid="tea-groups-empty">
                    <div>还没有群聊</div>
                    <div className="faint">拉上几位好友和助理，一起同步进展与想法</div>
                  </div>
                ) : (
                  <div className="tea-type-list">
                    {groupRooms.map((room) => {
                      const activeCount = room.members.filter((m) => m.leftAt === null).length;
                      const epoch = computeGroupMaxEpoch(room);
                      const msgs = state.messagesByRoom[room.id] ?? [];
                      const last = msgs[msgs.length - 1];
                      const unread = state.unreadByRoom[room.id] ?? 0;
                      const isActive = threadRoom?.id === room.id;
                      return (
                        <button
                          key={room.id}
                          type="button"
                          className={`tea-type-row${isActive ? " is-active" : ""}`}
                          data-testid="tea-side-group-row"
                          data-room-id={room.id}
                          onClick={() => openTeaSideThread(room.id)}
                        >
                          <RoomAvatar room={room} selfIdentityId={state.identity?.identityId} selfAvatarSrc={selfAvatarSrc} />
                          <div className="tea-type-row-body">
                            <div className="tea-type-row-top">
                              <span className="tea-type-row-name truncate">{room.title}</span>
                              <span
                                className="tea-epoch-badge"
                                data-testid="tea-group-epoch-badge"
                                data-epoch={epoch}
                              >
                                {activeCount} 人
                              </span>
                            </div>
                            <div className="tea-type-row-bottom">
                              <span className="tea-type-row-sub truncate">
                                {last ? (last.verified ? last.text : "新消息") : "群聊已就绪"}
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
            </>
          ) : null}

          {/* Inline Universal Invite Strip (compact in `chats`, primary focus in `card`) */}
          {!state.vaultLocked ? (
          <section
            className="tea-invite-strip"
            data-testid="tea-type-card-invite"
            aria-label="临时邀请与添加好友"
          >
            <div className="row" style={{ justifyContent: "space-between", alignItems: "center" }}>
              <div className="tea-section-title">
                <Link2 size={12} />
                <span>邀请链接</span>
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
                    onClick={() => void copyText(state.activeInvite!.url, "已复制邀请链接")}
                  >
                    <Copy size={11.5} />
                    <span>复制链接</span>
                  </PocketButton>
                  <PocketButton
                    size="sm"
                    variant="soft"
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
                <span>{inviteBusy ? "生成中…" : "生成邀请链接"}</span>
              </PocketButton>
            )}

            {!state.isDemoMode && state.federationLocalInfo?.isLocalOrPrivate ? (
              <div className="tea-hub-active-bar tea-side-hub-notice" data-testid="tea-side-hub-notice">
                <span className="truncate">
                  {state.federationLocalInfo.federationHubUrl
                    ? `通过会合中继 ${extractTeaRelayHostname(state.federationLocalInfo.federationHubUrl) ?? "公网中继"} 签发`
                    : "当前中继在本地/内网，外网无法直连"}
                </span>
                <button
                  type="button"
                  className="tea-hub-link-btn"
                  data-testid="tea-side-hub-action-btn"
                  onClick={() => void openTeaInviteModal("dm").catch(() => {})}
                >
                  {state.federationLocalInfo.federationHubUrl ? "更改" : "设置会合中继"}
                </button>
              </div>
            ) : null}

            <div className="tea-invite-paste">
              <PocketInput
                data-testid="tea-side-paste-invite-input"
                value={pasteLink}
                onChange={(e) => setPasteLink(e.target.value)}
                placeholder="粘贴好友发来的邀请链接…"
              />
              <PocketButton
                size="sm"
                variant="soft"
                data-testid="tea-side-verify-invite-btn"
                disabled={!pasteLink.trim() || inviteBusy || state.vaultLocked}
                onClick={() => void handleVerifyIncoming()}
              >
                添加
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
                <UserPlus size={12} />
                <span>预览好友邀请确认卡片</span>
              </PocketButton>
            ) : null}
          </section>
          ) : null}
        </div>

        {/* Right Thread Column rendered side-by-side when 2-Column Split (`展开双栏`) is ON */}
        {!state.vaultLocked && wideSplit ? renderThreadColumn(threadRoom, false) : null}
      </div>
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
    <div className="tea-filter-row" role="tablist" aria-label="茶话会会话筛选">
      {(
        [
          ["all", "全部"],
          ["dm", "好友"],
          ["group", "群聊"],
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
  selfAvatarSrc,
  messagesByRoom,
  unreadByRoom,
  onSelect,
}: {
  rooms: readonly TeaRoomSummary[];
  peers: readonly TeaPeerView[];
  filter: TeaRosterFilter;
  selectedRoomId: string | null;
  selfIdentityId?: string | null;
  selfAvatarSrc?: string;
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
      <div className="tea-rail-empty-hint" data-testid="tea-rail-empty-hint">
        <Users size={16} />
        <div>
          {filter === "group"
            ? "暂无群聊"
            : filter === "dm"
              ? "暂无好友会话"
              : "暂无好友会话"}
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
            : "新消息"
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
            <RoomAvatar room={room} selfIdentityId={selfIdentityId} selfAvatarSrc={selfAvatarSrc} />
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
 * Full-Stage Two-Column Tea Circle View (Topbar 4th Tab `茶话会`).
 */
export const TeaHouseFullStage = memo(function TeaHouseFullStage({
  onShrinkToSideCard,
}: {
  onShrinkToSideCard: () => void;
}) {
  const toast = useToast();
  const state = teaHouseStore.use((s) => s);
  const assistantCustomName = assistantAvatarStore.use((s) => s.customName);
  const deviceName = settingsStore.use((s) => s.deviceName);
  const vaultSummary = useMemo(() => formatTeaVaultSummary(state.vaultMeta), [state.vaultMeta]);
  const selfName = resolveTeaSelfName(state.identity, {
    vaultLocked: state.vaultLocked,
    hasSocialData: !vaultSummary.isEmptyShell,
    assistantCustomName,
    deviceName,
  });
  const selfAvatar = useTeaSelfAvatars();
  const selfAvatarSrc = selfAvatar.staticSrc;
  const selfAnimatedSrc = selfAvatar.animatedSrc;

  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [editingSelf, setEditingSelf] = useState(false);
  const [membersOpen, setMembersOpen] = useState(false);
  const [confirmUnlinkPeerId, setConfirmUnlinkPeerId] = useState<string | null>(null);
  const [unlinking, setUnlinking] = useState(false);
  const [oneClickBusy, setOneClickBusy] = useState(false);

  useEffect(() => {
    void ensureTeaHouseStarted().catch(() => {});
    return acquireTeaSurfaceActive("full");
  }, []);

  const activeRoom =
    state.rooms.find((r) => r.id === state.activeRoomId) ?? state.rooms[0] ?? null;

  useEffect(() => {
    setMembersOpen(false);
    setConfirmUnlinkPeerId(null);
  }, [activeRoom?.id]);

  const activePeerMember =
    activeRoom?.kind === "dm"
      ? activeRoom.members.find((m) => m.identityId !== state.identity?.identityId)
      : undefined;

  const handleFullSend = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeRoom || !draft.trim() || sending) return;
    const text = draft.trim();
    setDraft("");
    setSending(true);
    try {
      await sendTeaMessage(activeRoom.id, text);
    } catch {
      toast("发送消息失败，请稍后重试", true);
      setDraft(text);
    } finally {
      setSending(false);
    }
  };

  const handleLeaveGroup = async () => {
    if (!activeRoom || activeRoom.kind !== "group") return;
    try {
      await leaveTeaRoom(activeRoom.id);
      toast("已退出群聊");
    } catch {
      toast("退出群聊失败", true);
    }
  };

  const handleUnlinkActivePeer = async () => {
    if (!activeRoom || !activePeerMember) return;
    setUnlinking(true);
    try {
      await removeTeaPeer(activePeerMember.identityId);
      setConfirmUnlinkPeerId(null);
      toast(`已与 ${activeRoom.title} 解除好友关系`);
    } catch {
      toast("解除好友失败，请稍后重试", true);
    } finally {
      setUnlinking(false);
    }
  };

  const handleOneClickInit = async () => {
    setOneClickBusy(true);
    try {
      await resetAndInitTeaHouse();
      toast("茶话会已初始化，现在可以邀请好友了");
    } catch {
      toast("初始化茶话会失败，请稍后重试", true);
    } finally {
      setOneClickBusy(false);
    }
  };

  const selfSubtitle = state.vaultLocked
    ? vaultSummary.isEmptyShell
      ? "点击右侧按钮即可在本机启用"
      : vaultSummary.deviceLabel
        ? `原设备：${vaultSummary.deviceLabel}`
        : "需同步密钥解锁或重新初始化"
    : formatProfileSpecialtyLine(state.identity, "日常研发 · 协作交流");

  const editingSelfActive = editingSelf && !state.vaultLocked;

  return (
    <section className="tea-full" data-testid="tea-full-stage" aria-label="茶话会全屏空间">
      <div className={`tea-rail${editingSelfActive ? " is-editing-self" : ""}`}>
        <div className="tea-hd">
          <span className="tea-title">茶话会</span>
          <span className="tea-hd-sub">好友与助理协作圈</span>
        </div>

        <div className={`tea-self-card-wrap${editingSelfActive ? " is-editing" : ""}`}>
          <div className="tea-self-card" data-testid="tea-self-card">
            <PulsingAvatar
              src={selfAnimatedSrc}
              alt={selfName}
              size={42}
              live={!state.vaultLocked}
              testId="tea-full-self-avatar-btn"
              avatarId={selfAvatar.avatarId}
              avatarKind={selfAvatar.sourceKind}
            />
            <div className="tea-self-card-meta">
              <div className="tea-self-card-name-row">
                <span className="truncate" data-testid="tea-self-name">{selfName}</span>
                <span
                  className={`tea-self-card-badge${state.vaultLocked ? " is-pending" : ""}`}
                  data-testid="tea-self-status-badge"
                >
                  {state.vaultLocked ? (vaultSummary.isEmptyShell ? "未启用" : "待解锁") : "在线"}
                </span>
              </div>
              <div
                className="tea-self-card-sub truncate"
                data-testid="tea-self-specialty-line"
              >
                {selfSubtitle}
              </div>
            </div>
            {!state.vaultLocked ? (
              <PocketIconButton
                size="sm"
                tooltip="编辑名片与擅长方向"
                active={editingSelf}
                data-testid="tea-full-edit-profile-btn"
                onClick={() => setEditingSelf((v) => !v)}
              >
                <Pencil size={13} />
              </PocketIconButton>
            ) : null}
          </div>

          {!state.vaultLocked && state.identity?.specialties && state.identity.specialties.length > 0 && !editingSelf ? (
            <div className="tea-spec-chips" data-testid="tea-self-specialties">
              {state.identity.specialties.map((spec) => (
                <span key={spec} className="tea-spec-chip">{spec}</span>
              ))}
            </div>
          ) : null}

          {editingSelf && !state.vaultLocked ? (
            <div style={{ padding: "0 12px 10px" }}>
              <TeaAccountEditor identity={state.identity} onDone={() => setEditingSelf(false)} />
            </div>
          ) : null}
        </div>

        {state.vaultLocked ? (
          <div className="tea-rail-pending" data-testid="tea-rail-init-pending">
            <KeyRound size={18} />
            <div className="tea-rail-pending-title">
              {vaultSummary.isEmptyShell ? "等待在本机初始化" : "等待多端同步解锁"}
            </div>
            <div className="tea-rail-pending-sub">
              {vaultSummary.isEmptyShell
                ? "完成右侧一键初始化后，好友与群聊列表会显示在这里。"
                : "输入同步密钥或重新初始化后，好友与群聊列表会显示在这里。"}
            </div>
          </div>
        ) : editingSelfActive ? null : (
          <>
            <div className="tea-self-actions">
              <PocketButton
                size="sm"
                variant="primary"
                data-testid="tea-full-invite-btn"
                onClick={() => void openTeaInviteModal("dm").catch(() => toast("生成邀请链接失败", true))}
              >
                <UserPlus size={12} />
                <span>邀请好友</span>
              </PocketButton>
              <PocketButton
                size="sm"
                variant="ghost"
                data-testid="tea-full-create-group-btn"
                onClick={() => setTeaCreateGroupOpen(true)}
              >
                <Users size={12} />
                <span>新建群聊</span>
              </PocketButton>
            </div>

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
              selfAvatarSrc={selfAvatarSrc}
              messagesByRoom={state.messagesByRoom}
              unreadByRoom={state.unreadByRoom}
              onSelect={selectTeaFullRoom}
            />
          </>
        )}
      </div>

      <div className="tea-chat-pane">
        {state.vaultLocked ? (
          <div className="tea-init-stage">
            <div
              className="tea-init-card"
              data-testid="tea-init-guide-card"
              data-init-mode={vaultSummary.isEmptyShell ? "empty-shell" : "has-data"}
            >
              <PulsingAvatar src={selfAnimatedSrc} alt={selfName} size={60} />
              <div className="tea-init-card-title">
                {vaultSummary.isEmptyShell ? "开启本机茶话会" : "多端同步待解锁"}
              </div>
              <div className="tea-init-summary" data-testid="tea-vault-meta-summary">
                {vaultSummary.summaryLine}
              </div>
              {vaultSummary.isEmptyShell ? (
                <>
                  <div className="tea-init-card-desc">
                    点一下即可在本机直接初始化茶话会并开启云端同步，完成后马上可以邀请好友加入。
                  </div>
                  <div className="tea-init-actions">
                    <PocketButton
                      size="sm"
                      variant="primary"
                      style={{ width: "100%" }}
                      data-testid="tea-one-click-init-btn"
                      disabled={oneClickBusy}
                      onClick={() => void handleOneClickInit()}
                    >
                      <Sparkles size={13} />
                      <span>{oneClickBusy ? "正在初始化茶话会…" : "一键初始化茶话会"}</span>
                    </PocketButton>
                    <div className="tea-init-actions-row">
                      <button
                        type="button"
                        className="tea-text-link"
                        data-testid="tea-open-sync-key-btn"
                        onClick={() => setTeaE2eeModalOpen(true)}
                      >
                        或从已有设备输入同步密钥
                      </button>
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
                </>
              ) : (
                <>
                  <div className="tea-init-card-desc">
                    在原设备的茶话会设置里复制同步密钥即可同步全部好友与聊天记录；如果不再需要旧数据，也可以在本机重新初始化。
                  </div>
                  <div className="tea-init-actions">
                    <div className="tea-init-actions-row">
                      <PocketButton
                        size="sm"
                        variant="primary"
                        style={{ flex: 1 }}
                        data-testid="tea-unlock-sync-key-btn"
                        onClick={() => setTeaE2eeModalOpen(true)}
                      >
                        <KeyRound size={13} />
                        <span>输入多端同步密钥</span>
                      </PocketButton>
                      <PocketButton
                        size="sm"
                        variant="soft"
                        style={{ flex: 1 }}
                        data-testid="tea-reinit-local-btn"
                        onClick={() => setTeaResetConfirmOpen(true)}
                      >
                        <RefreshCw size={13} />
                        <span>在本机重新初始化</span>
                      </PocketButton>
                    </div>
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
                </>
              )}
            </div>
          </div>
        ) : !state.ready && state.initializing ? (
          <div className="tea-empty-box" data-testid="tea-init-loading">
            <RefreshCw size={22} />
            <div style={{ fontSize: 13.5, fontWeight: 650, color: "var(--tea-ink)" }}>正在准备茶话会…</div>
            <div style={{ fontSize: 12 }}>正在同步本机名片与好友资料，请稍候</div>
          </div>
        ) : activeRoom ? (
          <>
            <div className="tea-chat-hd">
              <div style={{ display: "flex", alignItems: "center", gap: 11, minWidth: 0 }}>
                {activeRoom.kind === "dm" ? (
                  <PulsingAvatar
                    src={resolveTeaAnimatedAvatarSrc(activePeerMember?.avatarId)}
                    alt={activeRoom.title}
                    size={38}
                    live
                  />
                ) : (
                  <RoomAvatar room={activeRoom} selfIdentityId={state.identity?.identityId} selfAvatarSrc={selfAvatarSrc} />
                )}
                <div style={{ minWidth: 0 }}>
                  <div className="truncate" style={{ fontSize: 14.5, fontWeight: 700 }}>{activeRoom.title}</div>
                  <div className="truncate" style={{ fontSize: 11.5, color: "var(--tea-faint)" }}>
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
                ) : activePeerMember ? (
                  <PocketButton
                    size="sm"
                    variant="ghost"
                    data-testid="tea-full-unlink-peer-btn"
                    onClick={() =>
                      setConfirmUnlinkPeerId((cur) =>
                        cur === activePeerMember.identityId ? null : activePeerMember.identityId,
                      )
                    }
                  >
                    <UserMinus size={12} />
                    <span>解除好友</span>
                  </PocketButton>
                ) : null}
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

            {activeRoom.kind === "dm" && activePeerMember && confirmUnlinkPeerId === activePeerMember.identityId ? (
              <div className="tea-inline-confirm-bar" style={{ marginInline: 22 }} data-testid="tea-full-unlink-confirm">
                <span>解除与 {activeRoom.title} 的好友关系后，双方将移除此私聊并停止助理互通。</span>
                <div className="row" style={{ gap: 6, flexShrink: 0 }}>
                  <PocketButton size="sm" variant="ghost" disabled={unlinking} onClick={() => setConfirmUnlinkPeerId(null)}>
                    取消
                  </PocketButton>
                  <PocketButton
                    size="sm"
                    variant="primary"
                    data-testid="tea-full-unlink-confirm-btn"
                    disabled={unlinking}
                    onClick={() => void handleUnlinkActivePeer()}
                  >
                    确认解除
                  </PocketButton>
                </div>
              </div>
            ) : null}

            {activeRoom.kind === "group" && membersOpen ? (
              <div style={{ padding: "8px 18px 0" }}>
                <GroupMemberDrawer
                  room={activeRoom}
                  selfIdentityId={state.identity?.identityId}
                  selfAvatarSrc={selfAvatarSrc}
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
                  placeholder="发条消息给好友或对方小羊…"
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
          <div className="tea-empty-box" data-testid="tea-welcome-empty">
            <Users size={24} />
            <div style={{ fontSize: 14, fontWeight: 700, color: "var(--tea-ink)" }}>欢迎来到茶话会</div>
            <div style={{ fontSize: 12.5, maxWidth: 320 }}>
              点一下「邀请好友」发个链接，对方打开 Herdr Pocket 就能加上你的小羊。
            </div>
            <div className="row" style={{ marginTop: 6 }}>
              <PocketButton
                size="sm"
                variant="primary"
                data-testid="tea-welcome-invite-btn"
                onClick={() => void openTeaInviteModal("dm").catch(() => toast("生成邀请链接失败", true))}
              >
                <UserPlus size={13} />
                <span>邀请好友</span>
              </PocketButton>
              <PocketButton
                size="sm"
                variant="ghost"
                data-testid="tea-shrink-to-sidecard-btn"
                onClick={onShrinkToSideCard}
              >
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
 * All 4 PocketModal dialogs for Tea Circle (mounted ONLY when teaHouseEnabled === true):
 * 1. Monochrome orbit universal invite modal (15-min single-use link, countdown, copy, rotate, paste)
 * 2. Incoming friend / group confirmation modal (pure-white animated avatars + monochrome signal bridge)
 * 3. Create Group Chat modal
 * 4. Multi-Device Sync Settings modal
 */
export const TeaHouseModals = memo(function TeaHouseModals({
  includeFriendConfirm = true,
}: {
  includeFriendConfirm?: boolean;
} = {}) {
  const toast = useToast();
  const state = teaHouseStore.use((s) => s);
  const assistantCustomName = assistantAvatarStore.use((s) => s.customName);
  const deviceName = settingsStore.use((s) => s.deviceName);
  const vaultSummary = useMemo(() => formatTeaVaultSummary(state.vaultMeta), [state.vaultMeta]);
  const selfName = resolveTeaSelfName(state.identity, {
    vaultLocked: state.vaultLocked,
    hasSocialData: !vaultSummary.isEmptyShell,
    assistantCustomName,
    deviceName,
  });
  const selfAvatar = useTeaSelfAvatars();
  const selfAnimatedSrc = selfAvatar.animatedSrc;

  const [now, setNow] = useState(() => Date.now());
  const [pasteLink, setPasteLink] = useState("");
  const [busyAction, setBusyAction] = useState(false);
  const [orbitFlash, setOrbitFlash] = useState(false);
  const flashTimerRef = useRef<number | null>(null);

  const [groupTitle, setGroupTitle] = useState("");
  const [pickedMembers, setPickedMembers] = useState<string[]>([]);

  const [vaultKeyInput, setVaultKeyInput] = useState("");
  const [revealVaultKey, setRevealVaultKey] = useState(false);
  const [vaultKeyBusy, setVaultKeyBusy] = useState(false);
  const [resetBusy, setResetBusy] = useState(false);
  const [hubUrlInput, setHubUrlInput] = useState("");
  const [hubEditorOpen, setHubEditorOpen] = useState(false);
  const [hubBusy, setHubBusy] = useState(false);

  useEffect(() => {
    return () => {
      if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!state.inviteModalOpen || !state.activeInvite) return;
    setNow(Date.now());
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [state.inviteModalOpen, state.activeInvite]);

  const triggerOrbitFlash = () => {
    setOrbitFlash(false);
    if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current);
    requestAnimationFrame(() => {
      setOrbitFlash(true);
      flashTimerRef.current = window.setTimeout(() => {
        setOrbitFlash(false);
        flashTimerRef.current = null;
      }, 540);
    });
  };

  const handleCopyInvite = async () => {
    if (!state.activeInvite) return;
    try {
      await navigator.clipboard.writeText(state.activeInvite.url);
      toast("已复制邀请链接");
    } catch {
      toast("请手动选中并复制邀请链接", true);
    }
  };

  const handleRotate = async () => {
    setBusyAction(true);
    try {
      await rotateTeaInvite();
      toast("已作废旧链接并换发新邀请链接");
    } catch (err) {
      toast(err instanceof Error && err.message ? err.message : "刷新链接失败", true);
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
    } catch (err) {
      toast((err instanceof Error && err.message) ? err.message : "解析邀请链接失败，请确认链接完整且未过期", true);
    } finally {
      setBusyAction(false);
    }
  };

  const handleSaveHubUrl = async (nextUrl: string) => {
    setHubBusy(true);
    try {
      const updated = await saveTeaFederationHubUrl(nextUrl);
      setHubEditorOpen(false);
      setHubUrlInput(updated.federationHubUrl);
      toast(
        updated.federationHubUrl
          ? "已保存会合中继并自动更新邀请链接"
          : "已清除会合中继并切换回本地邀请链接",
      );
    } catch (err) {
      toast((err instanceof Error && err.message) ? err.message : "请填写可从公网访问的 HTTPS 中继地址", true);
    } finally {
      setHubBusy(false);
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

  const handleCreateGroup = async () => {
    if (!groupTitle.trim()) {
      toast("请先填写群聊名称", true);
      return;
    }
    setBusyAction(true);
    try {
      const room = await createTeaGroup(groupTitle.trim(), pickedMembers);
      setGroupTitle("");
      setPickedMembers([]);
      toast(`已创建群聊「${room.title}」`);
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
      toast("已复制多端同步密钥，可在另一台设备导入解锁");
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
      toast(state.vaultLocked ? "多端同步已解锁" : "已更新多端同步密钥");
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
      toast("已生成新的多端同步密钥");
    } catch {
      toast("重新生成同步密钥失败", true);
    } finally {
      setVaultKeyBusy(false);
    }
  };

  const handleConfirmResetInit = async () => {
    setResetBusy(true);
    try {
      await resetAndInitTeaHouse();
      toast("已重新初始化本机茶话会，现在可以邀请好友了");
    } catch {
      toast("重新初始化失败，请稍后重试", true);
    } finally {
      setResetBusy(false);
    }
  };

  return (
    <>
      {/* Modal 1: Monochrome Minimal Hairline Universal Invite */}
      <PocketModal
        open={state.inviteModalOpen}
        onOpenChange={(open) => {
          if (!open) closeTeaInviteModal();
        }}
        title={state.inviteModalKind === "group" ? "邀请好友加入群聊" : "邀请好友加入茶话会"}
        subtitle="发给对方即可直接点开，15 分钟内单次有效"
        width={436}
      >
        <div className="stack" data-testid="tea-invite-modal">
          <div className="tea-invite-ticket">
            <div className="tea-orbit-stage">
              <div className="tea-orbit-ring r2" aria-hidden="true" />
              <div className="tea-orbit-ring r1" aria-hidden="true" />
              <button
                type="button"
                className={`tea-av-btn${orbitFlash ? " is-flash" : ""}`}
                data-testid="tea-invite-avatar-pulse-btn"
                title="点击触发头像光晕脉冲"
                onClick={triggerOrbitFlash}
              >
                <img
                  src={selfAnimatedSrc}
                  alt={selfName}
                  data-avatar-id={selfAvatar.avatarId}
                  data-avatar-kind={selfAvatar.sourceKind}
                />
              </button>
            </div>
            <div className="tea-link-bridge" aria-hidden="true">
              <span className="tea-bridge-node">{selfName}</span>
              <span className="tea-bridge-line" />
              <span className="tea-bridge-node">对方助理</span>
            </div>
            <div style={{ fontSize: 15, fontWeight: 750, color: "var(--tea-ink)" }}>
              {selfName} 邀请你加入茶话会
            </div>
            <div style={{ fontSize: 12, color: "var(--tea-muted)" }}>
              确认后，你们和各自的助理都可以在茶话会里即时互通
            </div>
            <div className={`tea-invite-url${state.inviteError && !state.activeInvite ? " is-error" : ""}`}>
              <span className="truncate" data-testid="tea-invite-url-text">
                {state.activeInvite
                  ? state.activeInvite.url
                  : state.inviteError
                    ? "邀请链接生成失败"
                    : "正在生成好友邀请链接…"}
              </span>
              <span
                className="num"
                data-testid="tea-invite-countdown"
                style={{ fontWeight: 700, color: "var(--tea-ink)", flexShrink: 0 }}
              >
                {state.activeInvite
                  ? formatTeaCountdown(state.activeInvite.invite.expiresAt, now)
                  : state.inviteError
                    ? "--:--"
                    : "15:00"}
              </span>
            </div>
            {state.inviteError && !state.activeInvite ? (
              <div className="tea-invite-error-note" data-testid="tea-invite-error-note">
                {state.inviteError}
              </div>
            ) : null}
            <div className="tea-invite-pills">
              <span className="tea-invite-pill">单次有效</span>
              <span className="tea-invite-pill">15 分钟自动过期</span>
              <span className="tea-invite-pill">桌面与手机通用</span>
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
              <span>复制邀请链接</span>
            </PocketButton>
            <PocketButton
              variant="ghost"
              data-testid="tea-rotate-invite-btn"
              disabled={busyAction || hubBusy}
              onClick={() => void handleRotate()}
            >
              <RefreshCw size={13} />
              <span>{state.inviteError && !state.activeInvite ? "重试" : "换新链接"}</span>
            </PocketButton>
          </div>

          {!state.isDemoMode && state.federationLocalInfo?.isLocalOrPrivate ? (
            state.federationLocalInfo.federationHubUrl && !hubEditorOpen ? (
              <div className="tea-hub-active-bar" data-testid="tea-hub-active-note">
                <span className="truncate">
                  通过会合中继 {extractTeaRelayHostname(state.federationLocalInfo.federationHubUrl) ?? "公网中继"} 签发 · 仅转发密文
                </span>
                <span className="tea-hub-active-actions">
                  <button
                    type="button"
                    className="tea-hub-link-btn"
                    data-testid="tea-hub-change-btn"
                    disabled={hubBusy}
                    onClick={() => {
                      setHubUrlInput(state.federationLocalInfo?.federationHubUrl ?? "");
                      setHubEditorOpen(true);
                    }}
                  >
                    更改
                  </button>
                  <button
                    type="button"
                    className="tea-hub-link-btn"
                    data-testid="tea-hub-clear-btn"
                    disabled={hubBusy}
                    onClick={() => void handleSaveHubUrl("")}
                  >
                    清除
                  </button>
                </span>
              </div>
            ) : (
              <div className="tea-hub-panel" data-testid="tea-local-hub-banner">
                <div className="tea-hub-panel-text">
                  当前中继在本地/内网运行，外网好友无法直连；填写任意公网中继地址作为零知识会合点即可跨网互通（仅转发密文），或让公网好友发邀请给你。
                </div>
                <div className="row">
                  <PocketInput
                    data-testid="tea-hub-url-input"
                    value={hubUrlInput}
                    onChange={(e) => setHubUrlInput(e.target.value)}
                    placeholder="https://pocket.example.com"
                  />
                  <PocketButton
                    variant="primary"
                    data-testid="tea-hub-save-btn"
                    disabled={!hubUrlInput.trim() || hubBusy}
                    onClick={() => void handleSaveHubUrl(hubUrlInput)}
                  >
                    保存并更新邀请
                  </PocketButton>
                </div>
                {hubEditorOpen ? (
                  <div style={{ display: "flex", justifyContent: "flex-end" }}>
                    <button
                      type="button"
                      className="tea-hub-link-btn"
                      data-testid="tea-hub-cancel-edit-btn"
                      disabled={hubBusy}
                      onClick={() => setHubEditorOpen(false)}
                    >
                      取消更改
                    </button>
                  </div>
                ) : null}
              </div>
            )
          ) : null}

          <div style={{ borderTop: "1px solid var(--tea-line)", paddingTop: 12 }} className="stack">
            <div style={{ fontSize: 12, fontWeight: 650, color: "var(--tea-muted)" }}>
              收到好友发来的邀请链接？粘贴即可添加
            </div>
            <div className="row">
              <PocketInput
                data-testid="tea-paste-invite-input"
                value={pasteLink}
                onChange={(e) => setPasteLink(e.target.value)}
                placeholder="粘贴 https://.../tea/invite/... 或应用链接"
              />
              <PocketButton
                variant="soft"
                data-testid="tea-preview-invite-btn"
                disabled={!pasteLink.trim() || busyAction}
                onClick={() => void handlePreviewPasted()}
              >
                打开名片
              </PocketButton>
            </div>
            {state.isDemoMode ? (
              <PocketButton
                variant="ghost"
                data-testid="tea-demo-incoming-invite-btn"
                disabled={busyAction}
                onClick={() => void handleDemoIncoming()}
              >
                预览好友邀请确认卡片
              </PocketButton>
            ) : null}
          </div>
        </div>
      </PocketModal>

      {/* Modal 2: Compact Friend Invite Confirmation Card (omitted when root App overlay hosts the singleton) */}
      {includeFriendConfirm ? <TeaHouseFriendConfirmModal /> : null}

      {/* Modal 3: Create Group Chat */}
      <PocketModal
        open={state.createGroupOpen}
        onOpenChange={setTeaCreateGroupOpen}
        title="新建群聊"
        subtitle="邀请几位好友和他们的助理一起交流"
        width={436}
      >
        <div className="stack" data-testid="tea-create-group-modal">
          <PocketInput
            data-testid="tea-group-title-input"
            value={groupTitle}
            onChange={(e) => setGroupTitle(e.target.value)}
            placeholder="给群聊起个名字，例如：周五发版茶话会"
          />
          <div style={{ fontSize: 12, fontWeight: 650, color: "var(--tea-muted)" }}>
            选择首批加入的好友（已选 {pickedMembers.length} 位）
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
                    <div className="truncate" style={{ fontSize: 11, color: "var(--tea-faint)" }}>
                      {formatProfileSpecialtyLine(peer, "茶话会好友")}
                    </div>
                  </div>
                </div>
              );
            })}
            {state.peers.length === 0 ? (
              <div className="faint" style={{ padding: "8px 0" }}>暂无好友，也可以先创建空群再生成入群邀请链接</div>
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
              创建群聊
            </PocketButton>
          </div>
        </div>
      </PocketModal>

      {/* Modal 4: Multi-Device Sync Settings */}
      <PocketModal
        open={state.e2eeModalOpen}
        onOpenChange={setTeaE2eeModalOpen}
        title="多端同步设置"
        subtitle="让你的电脑和手机保持同一茶话会名片与聊天记录"
        width={436}
      >
        <div className="stack" data-testid="tea-e2ee-modal">
          <div style={{ fontSize: 12.5, color: "var(--tea-muted)", lineHeight: 1.6 }}>
            {state.vaultLocked
              ? "在原设备的茶话会设置里点「复制同步密钥」，粘贴到下方即可解锁并同步好友与聊天记录。"
              : "在另一台设备打开茶话会时，粘贴这串同步密钥即可无缝同步好友与消息，私密内容默认仅在你的设备本地可读。"}
          </div>

          <div className="tea-fp-box" data-testid="tea-vault-sync-section">
            <div className="row" style={{ justifyContent: "space-between", alignItems: "center" }}>
              <div style={{ fontSize: 11.5, fontWeight: 700, color: "var(--tea-ink)", display: "flex", alignItems: "center", gap: 5 }}>
                <KeyRound size={12} />
                <span>多端同步密钥</span>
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
            <div style={{ fontSize: 11.5, color: "var(--tea-muted)", lineHeight: 1.5 }}>
              {state.isDemoMode
                ? "当前为本地演示模式；连接个人中继后会自动同步到同账号各端。"
                : "密钥仅保存在本机，换机或新增设备时可用于恢复同步。"}
            </div>
            {!state.vaultLocked && state.vaultSyncKey ? (
              <div
                className="mono"
                data-testid="tea-vault-key-display"
                style={{
                  fontSize: 11.5,
                  padding: "6px 8px",
                  borderRadius: 8,
                  background: "var(--tea-surface)",
                  border: "1px solid var(--tea-line)",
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
                    : "输入其他设备同步密钥或自定义口令（至少 8 位）"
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
                  <span>生成新的同步密钥</span>
                </PocketButton>
              </div>
            ) : null}
            {state.vaultLocked ? (
              <div className="row" style={{ justifyContent: "space-between", paddingTop: 4 }}>
                <span style={{ fontSize: 11.5, color: "var(--tea-muted)" }}>找不到旧设备？</span>
                <button
                  type="button"
                  className="tea-text-link"
                  data-testid="tea-modal-reset-trigger-btn"
                  disabled={resetBusy}
                  onClick={() => {
                    setTeaE2eeModalOpen(false);
                    if (vaultSummary.isEmptyShell) {
                      void handleConfirmResetInit();
                    } else {
                      setTeaResetConfirmOpen(true);
                    }
                  }}
                >
                  {vaultSummary.isEmptyShell ? "一键初始化茶话会" : "在本机重新初始化"}
                </button>
              </div>
            ) : null}
          </div>
          <div className="row" style={{ justifyContent: "flex-end" }}>
            <PocketButton variant="primary" onClick={() => setTeaE2eeModalOpen(false)}>完成</PocketButton>
          </div>
        </div>
      </PocketModal>

      {/* Modal 5: Confirm Destructive Local Re-Initialization (only when cloud vault has real social data) */}
      <PocketModal
        open={state.resetConfirmOpen}
        onOpenChange={(open) => {
          if (!resetBusy) setTeaResetConfirmOpen(open);
        }}
        title="确认在本机重新初始化？"
        subtitle="将清空云端旧的茶话会记录并在本机重建全新名片"
        width={420}
      >
        <div className="stack" data-testid="tea-reset-confirm-modal">
          <div className="tea-init-summary" style={{ textAlign: "left" }}>
            {vaultSummary.summaryLine}
          </div>
          <div style={{ fontSize: 12.5, color: "var(--tea-muted)", lineHeight: 1.6 }}>
            确认后将清空旧的好友列表、群聊和聊天记录，并在本机新建一个全新的茶话会身份。此操作不可撤销；如果希望保留旧记录，请取消并输入原设备的同步密钥。
          </div>
          <div className="row" style={{ justifyContent: "flex-end", gap: 8 }}>
            <PocketButton
              variant="ghost"
              data-testid="tea-reset-confirm-cancel-btn"
              disabled={resetBusy}
              onClick={() => setTeaResetConfirmOpen(false)}
            >
              取消
            </PocketButton>
            <PocketButton
              variant="primary"
              data-testid="tea-reset-confirm-submit-btn"
              disabled={resetBusy}
              onClick={() => void handleConfirmResetInit()}
            >
              <RefreshCw size={12} />
              <span>{resetBusy ? "正在重建…" : "确认清空并重新初始化"}</span>
            </PocketButton>
          </div>
        </div>
      </PocketModal>
    </>
  );
});

/**
 * Compact Monochrome Friend Invite Confirmation Card (`确认添加好友`) & Tea House 1-click enable guide (`收到茶会邀请`).
 * Mounted uniquely at root `App.tsx` overlays across all desktop modes and mobile H5 shells
 * (strictly 1 PocketModal at any time; `visibleModalCount <= 1`).
 */
export const TeaHouseFriendConfirmModal = memo(function TeaHouseFriendConfirmModal() {
  const toast = useToast();
  const confirmInvite = teaHouseStore.use((s) => s.confirmInvite);
  const inviteEnablePromptUrl = teaHouseStore.use((s) => s.inviteEnablePromptUrl);
  const incomingInviteError = teaHouseStore.use((s) => s.incomingInviteError);
  const selfAvatar = useTeaSelfAvatars();
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!incomingInviteError) return;
    toast(incomingInviteError, true);
    clearIncomingTeaInviteError();
  }, [incomingInviteError, toast]);

  const handleAccept = async () => {
    setBusy(true);
    try {
      const res = await acceptPendingTeaInvite();
      toast(
        res.room.kind === "group"
          ? `已加入群聊「${res.room.title}」`
          : `已添加 ${res.peer.displayName} 为好友`,
      );
    } catch (err) {
      toast((err instanceof Error && err.message) ? err.message : "添加好友失败，请确认邀请链接未过期", true);
    } finally {
      setBusy(false);
    }
  };

  const handleEnableAndPreview = async () => {
    if (!inviteEnablePromptUrl) return;
    setBusy(true);
    try {
      await enableTeaHouseAndPreviewInvite(inviteEnablePromptUrl);
    } catch (err) {
      toast((err as Error)?.message || "开启茶会或加载邀请失败，请稍后重试", true);
    } finally {
      setBusy(false);
    }
  };

  const showConfirm = Boolean(confirmInvite);
  const showEnablePrompt = !showConfirm && Boolean(inviteEnablePromptUrl);
  const creator = confirmInvite?.preview.creator;
  const specs = creator?.specialties ?? [];
  const bioLine = creator?.bio || creator?.statusText || "确认后，你们和各自的助理都可以在茶话会里即时互通";
  const currentServerUrl = settingsStore.use((s) => s.server);
  const crossRelayHost = useMemo(() => {
    const remote = confirmInvite?.preview.homeRelayUrl;
    if (!remote || isSameTeaRelayBaseUrl(remote, currentServerUrl)) return null;
    return extractTeaRelayHostname(remote);
  }, [confirmInvite?.preview.homeRelayUrl, currentServerUrl]);

  return (
    <PocketModal
      open={showConfirm || showEnablePrompt}
      onOpenChange={(open) => {
        if (!open && !busy) {
          if (showConfirm) dismissPendingTeaInvite();
          if (showEnablePrompt) dismissTeaInviteEnablePrompt();
        }
      }}
      title={
        showConfirm
          ? confirmInvite?.preview.kind === "group"
            ? "群聊邀请"
            : "确认添加好友"
          : "收到茶会邀请"
      }
      width={384}
    >
      {showConfirm && confirmInvite && creator ? (
        <div className="tea-friend-card" data-testid="tea-confirm-invite-modal">
          <div className="tea-friend-card-hero">
            <div className="tea-friend-av-ring">
              <img
                className="tea-invite-av"
                src={resolveTeaAnimatedAvatarSrc(creator.avatarId)}
                alt={creator.displayName}
              />
            </div>
            <div className="tea-friend-beam" aria-hidden="true">
              <span className="tea-friend-beam-line" />
              <span className="tea-friend-beam-node"><Link2 size={12} /></span>
            </div>
            <div className="tea-friend-av-ring is-self">
              <img
                className="tea-invite-av"
                src={selfAvatar.animatedSrc}
                alt="你的助理"
                data-avatar-id={selfAvatar.avatarId}
                data-avatar-kind={selfAvatar.sourceKind}
              />
            </div>
          </div>
          <div className="tea-friend-card-name">{creator.displayName}</div>
          {crossRelayHost ? (
            <div className="tea-friend-card-origin" data-testid="tea-confirm-relay-origin">
              来自跨中继 · {crossRelayHost}
            </div>
          ) : null}
          <div className="tea-friend-card-sub">
            {confirmInvite.preview.kind === "group"
              ? `邀请你加入群聊「${confirmInvite.preview.roomTitle || "茶话会群聊"}」`
              : bioLine}
          </div>
          {specs.length > 0 ? (
            <div className="tea-spec-chips is-center" data-testid="tea-confirm-specialties">
              {specs.map((spec) => (
                <span key={spec} className="tea-spec-chip">{spec}</span>
              ))}
            </div>
          ) : null}
          <div className="tea-friend-card-actions">
            <PocketButton
              variant="ghost"
              style={{ flex: 1 }}
              data-testid="tea-dismiss-invite-btn"
              disabled={busy}
              onClick={dismissPendingTeaInvite}
            >
              暂不添加
            </PocketButton>
            <PocketButton
              variant="primary"
              style={{ flex: 1 }}
              data-testid="tea-accept-invite-btn"
              disabled={busy}
              onClick={() => void handleAccept()}
            >
              {confirmInvite.preview.kind === "group" ? "确认加入群聊" : "确认添加"}
            </PocketButton>
          </div>
        </div>
      ) : showEnablePrompt ? (
        <div className="tea-friend-card" data-testid="tea-invite-enable-prompt-modal">
          <div className="tea-friend-card-hero">
            <div className="tea-friend-av-ring is-self">
              <img
                className="tea-invite-av"
                src={selfAvatar.animatedSrc}
                alt="你的助理"
                data-avatar-id={selfAvatar.avatarId}
                data-avatar-kind={selfAvatar.sourceKind}
              />
            </div>
            <div className="tea-friend-beam" aria-hidden="true">
              <span className="tea-friend-beam-line" />
              <span className="tea-friend-beam-node"><Link2 size={12} /></span>
            </div>
            <div className="tea-friend-av-ring is-icon" aria-hidden="true">
              <div className="tea-invite-av-icon">
                <Users size={22} />
              </div>
            </div>
          </div>
          <div className="tea-friend-card-name">尚未开启茶话会</div>
          <div className="tea-friend-card-sub">
            当前账号尚未开启茶话会。开启后将自动初始化你的名片并加载对方好友邀请，随时可在设置中关闭。
          </div>
          <div className="tea-friend-card-actions">
            <PocketButton
              variant="ghost"
              style={{ flex: 1 }}
              data-testid="tea-invite-enable-cancel-btn"
              disabled={busy}
              onClick={dismissTeaInviteEnablePrompt}
            >
              暂不开启
            </PocketButton>
            <PocketButton
              variant="primary"
              style={{ flex: 1 }}
              data-testid="tea-invite-enable-confirm-btn"
              disabled={busy}
              onClick={() => void handleEnableAndPreview()}
            >
              {busy ? "正在开启…" : "开启茶会并查看邀请"}
            </PocketButton>
          </div>
        </div>
      ) : null}
    </PocketModal>
  );
});
