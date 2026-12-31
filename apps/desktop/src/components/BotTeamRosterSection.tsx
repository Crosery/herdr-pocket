/**
 * Compact「协作小队」roster section embedded in `.v3-dot-card`,
 * plus reusable 24-avatar pure-white portrait primitives (`BotAvatarImg`,
 * `BotAvatarPickerGrid`) and evidence-only `BotSpawnInlineCard`.
 */
import { Fragment, memo, useMemo, useRef, useState, type CSSProperties } from "react";
import { ChevronDown, ChevronRight, MessagesSquare, Plus, Search, X } from "lucide-react";
import { PROFILE_ICON } from "./RadioCommand";
import { PROJECT_BOT_LIMITS, UNBOUND_BOT_REPO, type BotRoleKind, type BotTemplateId } from "@herdr-pocket/protocol";
import { buildUniqueTopicMenuLabels, createIndependentBot } from "./collabBotClient";
import {
  BOT_AVATAR_OPTIONS,
  defaultBotAvatarIdForRole,
  getBotAvatarOption,
  resolveBotAvatarAsset,
  resolveBotAvatarFallbackAsset,
  resolveBotAvatarId,
  type BotAvatarId,
  type BotAvatarSubject,
} from "../lib/botAvatars";
import {
  BOT_PRESET_TEMPLATES,
  CUSTOM_SPACE_BINDING_VALUE,
  botCollaborationStore,
  buildBotBindingPatch,
  buildSpaceBindingChoices,
} from "../lib/botCollaborationClient";
import {
  applyRosterOrderFreeze,
  botSideSurfaceStore,
  openBotDirectSideSurface,
  openBotDirectTopicSideSurface,
  openBotRoomSideSurface,
  setBotRosterShowAll,
  type BotSideTransitionOrigin,
} from "../lib/botLifecycle";
import {
  COMPANION_TEAM_DEFAULT_PREVIEW_LIMIT,
  selectCompanionTeamPreview,
} from "../lib/assistantStageState";
import { assetUrl } from "../lib/bridge";
import { createProjectBot, projectBotStore, type ExtendedProjectBotRecord } from "../lib/projectBotClient";
import { assistantStageNavStore, markNavInputModality } from "../lib/assistantQuickRail";
import { directRoomIndex, filterRosterBySearch } from "../lib/botRosterSearch";
import { rosterMember } from "../lib/botRosterFocus";
import { liveStore } from "../lib/store";
import { PocketBadge, PocketButton, PocketIconButton, PocketInput, PocketSelect, useToast, type SelectOption } from "./PocketUI";
import "../styles/bot-collaboration.css";
import "../styles/team-create.css";

export type BotAvatarVisualState = "idle" | "working" | "needs_you";

export const BotAvatarImg = memo(function BotAvatarImg({
  bot,
  avatarId,
  size = 32,
  status = "idle",
  alt,
  className = "",
}: {
  bot?: BotAvatarSubject | null;
  avatarId?: string | null;
  size?: number;
  status?: BotAvatarVisualState;
  alt?: string;
  className?: string;
}) {
  const subject: BotAvatarSubject = avatarId ? { ...bot, avatarId } : (bot ?? {});
  const resolvedId = resolveBotAvatarId(subject);
  const opt = getBotAvatarOption(resolvedId);
  const primarySrc = assetUrl(resolveBotAvatarAsset(subject));
  const fallbackSrc = assetUrl(resolveBotAvatarFallbackAsset(subject));
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const src = failedSrc === primarySrc ? fallbackSrc : primarySrc;

  return (
    <span
      className={`bot-avatar-ring is-status-${status} is-plate-${opt.plate}${className ? ` ${className}` : ""}`}
      style={{ width: size, height: size }}
      data-avatar-id={resolvedId}
      data-status={status}
    >
      <img
        src={src}
        alt={alt || opt.label}
        className="bot-avatar-img"
        width={size}
        height={size}
        decoding="async"
        onError={() => {
          if (failedSrc !== primarySrc) setFailedSrc(primarySrc);
        }}
      />
      {status === "needs_you" ? <span className="bot-avatar-needs-dot" aria-hidden="true" /> : null}
    </span>
  );
});

export const BotAvatarPickerGrid = memo(function BotAvatarPickerGrid({
  selectedId,
  onSelect,
  testId = "bot-avatar-picker-grid",
}: {
  selectedId: BotAvatarId;
  onSelect: (id: BotAvatarId) => void;
  testId?: string;
}) {
  return (
    <div className="bot-avatar-picker-grid" role="listbox" aria-label="选择协作助理头像" data-testid={testId}>
      {BOT_AVATAR_OPTIONS.map((opt) => {
        const active = opt.id === selectedId;
        return (
          <button
            key={opt.id}
            type="button"
            role="option"
            aria-selected={active}
            className={`bot-avatar-picker-cell${active ? " is-selected" : ""}`}
            data-testid={`bot-avatar-option-${opt.id}`}
            title={`${opt.label} · ${opt.tagline}`}
            onClick={() => onSelect(opt.id)}
          >
            <BotAvatarImg avatarId={opt.id} size={34} alt={opt.label} />
            <span className="bot-avatar-picker-name truncate">{opt.label}</span>
          </button>
        );
      })}
    </div>
  );
});

export type BotSpawnObservedStatus = "queued" | "running" | "answered" | "failed" | "stopped" | "needs_you";

const SPAWN_STATUS_LABELS: Record<BotSpawnObservedStatus, { label: string; tone: "neutral" | "mint" | "warn" | "pink" }> = {
  queued: { label: "排队中", tone: "neutral" },
  running: { label: "处理中", tone: "mint" },
  answered: { label: "已回复", tone: "pink" },
  failed: { label: "未完成", tone: "warn" },
  stopped: { label: "已停止", tone: "neutral" },
  needs_you: { label: "需要你", tone: "warn" },
};

export interface BotSpawnInlineCardProps {
  botId: string;
  botName?: string;
  avatarId?: string;
  roleKind?: string;
  status: BotSpawnObservedStatus;
  summary?: string;
  onExpandDirect?: (botId: string) => void;
}

/**
 * Evidence-only main-chat delegation anchor card: displays ONLY real observed status,
 * 28px pure-white cute avatar, and a 1-click jump to open 1v1 direct chat in the right dock.
 */
export const BotSpawnInlineCard = memo(function BotSpawnInlineCard({
  botId,
  botName,
  avatarId,
  roleKind,
  status,
  summary,
  onExpandDirect,
}: BotSpawnInlineCardProps) {
  const botMeta = projectBotStore.use((s) =>
    s.overview?.projects.find((p) => p.bot.projectId === botId)?.bot as ExtendedProjectBotRecord | undefined,
  );
  const name = botName?.trim() || botMeta?.name || "协作助理";
  const badge = SPAWN_STATUS_LABELS[status];
  const avatarStatus: BotAvatarVisualState =
    status === "needs_you" || status === "failed" ? "needs_you" : status === "running" || status === "queued" ? "working" : "idle";
  const avatarSubject: BotAvatarSubject = {
    avatarId: avatarId || botMeta?.avatarId,
    roleKind: roleKind || botMeta?.roleKind,
    templateId: botMeta?.templateId,
  };

  return (
    <div className="bot-spawn-inline-card" data-testid="bot-spawn-inline-card" data-bot-id={botId} data-status={status}>
      <BotAvatarImg bot={avatarSubject} size={28} status={avatarStatus} alt={name} />
      <div className="bot-spawn-inline-meta">
        <div className="bot-spawn-inline-head">
          <strong className="truncate">{name}</strong>
          <PocketBadge tone={badge.tone}>{badge.label}</PocketBadge>
        </div>
        {summary?.trim() ? <span className="bot-spawn-inline-summary truncate">{summary.trim()}</span> : null}
      </div>
      <PocketButton
        size="sm"
        variant="soft"
        data-testid="bot-spawn-expand-direct-btn"
        onClick={() => {
          if (onExpandDirect) onExpandDirect(botId);
          else openBotDirectSideSurface(botId, "chat");
        }}
      >
        <span>在右侧展开 1v1</span>
        <ChevronRight size={12.5} />
      </PocketButton>
    </div>
  );
});

export interface BotTeamRosterSectionProps {
  onCloseCard?: () => void;
  onManageTeam?: () => void;
  search?: { query: string; change: (query: string) => void };
}

export const BotTeamRosterSection = memo(function BotTeamRosterSection({
  onCloseCard,
  onManageTeam,
  search,
}: BotTeamRosterSectionProps = {}) {
  const toast = useToast();
  const overview = projectBotStore.use((s) => s.overview);
  const items = projectBotStore.use((s) => s.itemsByProject);
  const needsYou = botCollaborationStore.use((s) => s.needsYou);
  const rooms = botCollaborationStore.use((s) => s.rooms);
  const devices = liveStore.use((s) => s.devices);
  const spaces = liveStore.use((s) => s.spaces);
  const agents = liveStore.use((s) => s.agents);

  const entries = useMemo(
    () => (Array.isArray(overview?.projects) ? overview.projects.filter((e) => Boolean(e?.bot?.projectId)) : []),
    [overview],
  );
  const groupRooms = useMemo(() => rooms.filter((r) => r.kind !== "direct"), [rooms]);
  const spaceChoices = useMemo(() => buildSpaceBindingChoices(devices, spaces, agents), [devices, spaces, agents]);
  const spaceOptions = useMemo<SelectOption[]>(
    () => [
      { value: UNBOUND_BOT_REPO, label: "不绑定工作空间", group: "独立助理" },
      ...spaceChoices.map(({ value, label, group, badge }) => ({ value, label, group, badge })),
    ],
    [spaceChoices],
  );

  const showAll = botSideSurfaceStore.use((s) => s.rosterShowAll);
  const anchorBotId = botSideSurfaceStore.use((s) => s.rosterAnchorBotId);
  const activeStageAssistantId = assistantStageNavStore.use((s) => s.activeAssistantId);
  const rosterOrderSnapshot = botSideSurfaceStore.use((s) => s.rosterOrderSnapshot);
  const returnPulseSeq = botSideSurfaceStore.use((s) => s.returnPulseSeq);
  const [creating, setCreating] = useState(false);

  const [templateId, setTemplateId] = useState<BotTemplateId>("project_pm");
  const [roleKind, setRoleKind] = useState<BotRoleKind>("project");
  const [name, setName] = useState("");
  const [avatarId, setAvatarId] = useState<BotAvatarId>(() => defaultBotAvatarIdForRole("project", "project_pm"));
  const form = useRef<HTMLDivElement>(null);
  const [binding, setBinding] = useState<string>(UNBOUND_BOT_REPO);
  const [repoPath, setRepoPath] = useState("");
  const [avatarsOpen, setAvatarsOpen] = useState(false);
  const [createError, setCreateError] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const [localQuery, setLocalQuery] = useState("");
  const query = search?.query ?? localQuery;
  const changeQuery = search?.change ?? setLocalQuery;
  const indexed = useMemo(() => {
    const byId = directRoomIndex(rooms);
    const byMember = new Map<string, typeof rooms>();
    for (const room of byId.values()) {
      const id = room.directBotId!;
      if (!byMember.has(id)) byMember.set(id, []);
      byMember.get(id)!.push(room);
    }
    const labels = new Map<string, string>();
    for (const topics of byMember.values()) {
      for (const item of buildUniqueTopicMenuLabels(topics)) labels.set(item.roomId, item.displayLabel);
    }
    return { byMember, labels };
  }, [rooms]);
  const sortableMembers = useMemo(
    () => entries.map(entry => {
      const records = items?.[entry.bot.projectId];
      return rosterMember(entry, Array.isArray(records) ? records : [], needsYou?.items ?? [],
        indexed.byMember.get(entry.bot.projectId) ?? []);
    }),
    [entries, items, needsYou, indexed],
  );

  const orderedAll = useMemo(() => {
    const full = selectCompanionTeamPreview(sortableMembers, Infinity);
    // Surface unresolved replies before idle history, without inventing a pending approval.
    for (const row of full.visible) {
      if (row.status === "idle" && row.entry.failedRooms.length) row.status = "needs_you";
    }
    full.visible.sort((a, b) => Number(a.status === "idle") - Number(b.status === "idle"));
    return applyRosterOrderFreeze(full.visible, rosterOrderSnapshot);
  }, [sortableMembers, rosterOrderSnapshot]);

  const preview = useMemo(() => {
    const matches = filterRosterBySearch(orderedAll, rooms, query);
    const visible = showAll || query.trim() ? matches : matches.slice(0, COMPANION_TEAM_DEFAULT_PREVIEW_LIMIT);
    const pending = matches.slice(visible.length).filter(row => row.entry.failedRooms.length || row.entry.needsCount);
    return { visible, totalCount: orderedAll.length, pending: pending.length };
  }, [orderedAll, showAll, rooms, query]);

  const captureRowOrigin = (target: HTMLElement | null, botId?: string | null): BotSideTransitionOrigin => {
    const orderSnapshot = orderedAll.map((m) => m.entry.projectId);
    const card = target?.closest<HTMLElement>(".v3-dot-card") ?? null;
    if (!target || !card) return { anchorBotId: botId ?? null, orderSnapshot };
    const cardRect = card.getBoundingClientRect();
    const rowRect = target.getBoundingClientRect();
    return {
      rosterScrollTop: card.scrollTop,
      originOffsetY: Math.round(rowRect.top - cardRect.top),
      anchorBotId: botId ?? null,
      orderSnapshot,
    };
  };

  const openMember = (button: HTMLButtonElement, id: string, roomId?: string) => {
    const origin = captureRowOrigin(button, id);
    if (!roomId) return openBotDirectSideSurface(id, "chat", origin);
    const room = directRoomIndex(botCollaborationStore.get().rooms).get(roomId);
    if (room?.directBotId !== id) return toast("话题已变更，请重新选择。", true);
    openBotDirectTopicSideSurface(id, roomId, origin);
  };

  const applyTemplate = (tplId: BotTemplateId) => {
    const tpl = BOT_PRESET_TEMPLATES.find((t) => t.id === tplId);
    if (!tpl) return;
    setTemplateId(tpl.id);
    setRoleKind(tpl.roleKind);
    setAvatarId(defaultBotAvatarIdForRole(tpl.roleKind, tpl.id));
    if (!name.trim()) setName(tpl.label);
  };

  const openInlineCreate = () => {
    const first = spaceChoices.find(choice => choice.deviceId && devices[choice.deviceId]?.online && choice.repoPath);
    setBinding(first?.value ?? UNBOUND_BOT_REPO);
    setRepoPath("");
    setCreateError("");
    setAvatarsOpen(false);
    setCreating(true);
  };

  const independent = binding === UNBOUND_BOT_REPO;
  const chosen = spaceChoices.find(c => c.value === binding);
  const missing = !independent && !chosen;
  const needsPath = !!chosen && !chosen.repoPath;
  const cleanPath = (chosen?.repoPath || repoPath).trim();
  const cleanName = name.trim();
  const nameError = cleanName && entries.some(entry => entry.bot.name === cleanName) ? "小队里已有同名助理，请换一个名称。" : "";
  const pathError = independent ? "" : !cleanPath ? "请输入项目文件夹的路径。" :
    cleanPath === UNBOUND_BOT_REPO ? "请填写实际路径，或选择不绑定工作空间。" :
    cleanPath.length > PROJECT_BOT_LIMITS.maxRepoPathChars ? `路径不能超过 ${PROJECT_BOT_LIMITS.maxRepoPathChars} 个字符。` : "";
  const canCreate = !submitting && !!cleanName && !nameError && !missing && !pathError;
  const handleCreate = async () => {
    if (!canCreate) return;
    setSubmitting(true);
    setCreateError("");
    try {
      const tpl = BOT_PRESET_TEMPLATES.find((t) => t.id === templateId);
      const created = independent
        ? await createIndependentBot(cleanName, tpl?.specialty ?? "", avatarId)
        : await createProjectBot({
            name: cleanName,
            repoPath: cleanPath,
            roleKind,
            templateId,
            avatarId,
            specialty: tpl?.specialty,
            soulSummary: tpl?.soulSummary,
            color: tpl?.color,
            ...buildBotBindingPatch({ mode: "create", choice: chosen, repoPath: cleanPath }),
          });
      setName("");
      setCreating(false);
      toast(`已添加协作助理「${created.name}」`);
      openBotDirectSideSurface(created.projectId, "chat");
    } catch {
      setCreateError("未能添加助理，请检查连接后重试。");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <section className="bot-team-roster" aria-label="协作小队" data-testid="bot-team-roster">
      <div className="bot-team-roster-head">
        <span className="bot-team-roster-title">协作小队</span>
        <div className="bot-team-roster-actions">
          {!creating && entries.length > 0 && onManageTeam ? (
            <PocketButton
              size="sm" variant="ghost" aria-label="管理协作小队"
              className="bot-team-head-link"
              data-testid="bot-team-manage-btn"
              onClick={onManageTeam}
            >
              管理
            </PocketButton>
          ) : null}
          {!creating && entries.length === 0 ? (
            <PocketButton
              size="sm"
              variant="ghost"
              className="bot-team-head-link"
              aria-label="添加协作助理"
              data-testid="bot-team-empty-add-btn"
              onClick={openInlineCreate}
            >
              <Plus {...PROFILE_ICON} />
              添加
            </PocketButton>
          ) : !creating ? (
            <PocketIconButton
              size="sm"
              tooltip="添加协作助理"
              aria-label="添加协作助理"
              data-testid="bot-team-add-toggle-btn"
              onClick={openInlineCreate}
            >
              <Plus {...PROFILE_ICON} />
            </PocketIconButton>
          ) : null}
          {onCloseCard ? (
            <PocketIconButton
              size="sm"
              tooltip="收起协作侧栏"
              aria-label="收起协作侧栏"
              className="rc-close"
              data-testid="dot-card-close-btn"
              onClick={onCloseCard}
            >
              <X {...PROFILE_ICON} />
            </PocketIconButton>
          ) : null}
        </div>
      </div>

      {creating ? (
        <div ref={form} className="bot-team-create-form" data-testid="bot-team-inline-create" aria-busy={submitting}>
          <label className="bt-field">
            <span>助理名称 <small>必填</small></span>
            <PocketInput
              value={name} required autoFocus disabled={submitting}
              maxLength={PROJECT_BOT_LIMITS.maxNameChars} placeholder="例如：策展助手"
              data-testid="bot-team-create-name-input" aria-invalid={!!nameError}
              onChange={e => { setName(e.target.value); setCreateError(""); }}
            />
            {nameError && <small className="bt-error" role="alert">{nameError}</small>}
          </label>
          <div className="bt-field">
            <span>工作空间 <small>可选</small></span>
            <PocketSelect
              size="sm" ariaLabel="绑定工作空间" disabled={submitting}
              value={binding} options={spaceOptions}
              onValueChange={value => {
                if (value !== binding) setRepoPath("");
                setBinding(value);
                setCreateError("");
              }}
            />
            {independent ? (
              <small>
                {spaceChoices.some(c => c.deviceId) ? "可直接聊天，不读取项目进度。" :
                  "暂无可选工作空间。不连接电脑也能聊天，无需填写路径。"}
              </small>
            ) : missing ? (
              <small className="bt-error" role="alert">原工作空间已不可用，请重新选择。</small>
            ) : needsPath ? (
              <small>{binding === CUSTOM_SPACE_BINDING_VALUE ? "用项目目录匹配电脑上的会话。只聊天可选「不绑定工作空间」。" :
                "这个工作空间没有提供目录，请填写对应电脑上的项目路径。"}</small>
            ) : (
              <small>项目目录：<bdi className="mono">{cleanPath}</bdi></small>
            )}
          </div>
          {needsPath && (
            <label className="bt-field">
              <span>项目目录 <small>必填</small></span>
              <PocketInput
                mono required disabled={submitting} value={repoPath} placeholder="项目文件夹路径"
                data-testid="bot-team-create-path-input" aria-invalid={!!repoPath && !!pathError}
                onChange={e => { setRepoPath(e.target.value); setCreateError(""); }}
              />
            </label>
          )}
          {!missing && pathError && (!needsPath || repoPath) && <small className="bt-error" role="alert">{pathError}</small>}
          <div className="bt-field" role="group" aria-label="选择分工">
            <span>分工</span>
            <div className="bot-preset-pills">
              {BOT_PRESET_TEMPLATES.map(tpl => (
                <PocketButton
                  key={tpl.id} size="sm" variant="ghost" disabled={submitting}
                  aria-pressed={templateId === tpl.id}
                  className={`bot-preset-pill${templateId === tpl.id ? " is-selected" : ""}`}
                  onClick={() => { applyTemplate(tpl.id); setCreateError(""); }}
                >
                  {tpl.label}
                </PocketButton>
              ))}
            </div>
          </div>
          <PocketButton
            variant="ghost" size="sm" disabled={submitting}
            className="bt-avatar-toggle" data-testid="bot-team-avatar-toggle"
            aria-expanded={avatarsOpen} onClick={() => setAvatarsOpen(open => !open)}
          >
            <BotAvatarImg avatarId={avatarId} size={28} alt={getBotAvatarOption(avatarId).label} />
            <span>{avatarsOpen ? "收起头像" : "选择头像"}</span>
            <ChevronDown {...PROFILE_ICON} />
          </PocketButton>
          {avatarsOpen && <BotAvatarPickerGrid
            selectedId={avatarId} testId="bot-team-create-avatar-grid"
            onSelect={id => {
              setAvatarId(id);
              setAvatarsOpen(false);
              form.current?.querySelector<HTMLButtonElement>(".bt-avatar-toggle")?.focus();
            }}
          />}
          {createError && <small role="alert" className="bt-error" data-testid="bot-team-create-error">{createError}</small>}
          <div className="bot-team-create-actions">
            <PocketButton
              size="sm" variant="ghost" disabled={submitting}
              data-testid="bot-team-create-cancel-btn" onClick={() => setCreating(false)}
            >取消</PocketButton>
            <PocketButton
              size="sm" variant="primary" disabled={!canCreate}
              data-testid="bot-team-create-submit-btn" onClick={() => void handleCreate()}
            >{submitting ? "添加中…" : "确认添加"}</PocketButton>
          </div>
        </div>
      ) : entries.length === 0 ? (
        <p className="bot-team-empty-copy" data-testid="bot-team-empty-state">添加一位助理，分担不同的工作。</p>
      ) : (
        <div className="bot-team-list" role="group" aria-label="小队成员">
          {(preview.totalCount > COMPANION_TEAM_DEFAULT_PREVIEW_LIMIT || query) && (
            <div className="bot-team-search">
              <Search {...PROFILE_ICON} />
              <PocketInput autoComplete="off" aria-label="搜索小队成员或话题" data-testid="bot-team-search"
                placeholder="姓名、专长或话题" value={query} onChange={e => changeQuery(e.target.value)}
                onKeyDown={e => {
                  if (e.key !== "Escape" || e.nativeEvent.isComposing || !query) return;
                  e.stopPropagation();
                  changeQuery("");
                }} />
              {query && <PocketIconButton size="sm" tooltip="清除搜索" aria-label="清除搜索"
                onClick={() => changeQuery("")}><X {...PROFILE_ICON} /></PocketIconButton>}
            </div>
          )}
          {!preview.visible.length && <p className="bot-team-empty-copy" role="status">没有匹配的成员或话题</p>}
          {preview.visible.map(({ entry, status, searchRoomId, searchTopic }, idx) => {
            const { bot, needsCount, targetRoomId, failedRooms } = entry;
            const id = bot.projectId;
            const target = searchRoomId ?? targetRoomId;
            const chosenTopic = searchRoomId ? indexed.labels.get(searchRoomId) ?? searchTopic : undefined;
            const topicFailed = !!searchRoomId && failedRooms.includes(searchRoomId);
            const caption = chosenTopic ? (topicFailed ? "待处理 · " : "话题 · ") + chosenTopic : entry.taskLine;
            const action = (roomId?: string) => (e: React.MouseEvent<HTMLButtonElement>) => {
              markNavInputModality(e.detail === 0);
              openMember(e.currentTarget, id, roomId);
            };
            const isCurrentOnStage = !searchRoomId && activeStageAssistantId === id;
            return (
              <Fragment key={JSON.stringify([id, searchRoomId])}>
                <PocketButton variant="ghost"
                  data-focus={chosenTopic ? topicFailed ? "failed" : "message" : entry.focus}
                  aria-label={`与${bot.name}对话，${caption}`}
                  aria-current={isCurrentOnStage ? "page" : undefined}
                  className={`bot-team-row${isCurrentOnStage ? " is-current-assistant" : ""}${returnPulseSeq > 0 && anchorBotId === id ? " is-anchor-restored" : ""}`}
                  style={{ "--stagger-i": idx } as CSSProperties}
                  data-testid={searchRoomId ? "bot-team-topic" : `bot-team-item-${id}`}
                  data-member={id} data-room={target}
                  data-status={status}
                  data-roster-anchor={returnPulseSeq > 0 && anchorBotId === id ? "true" : undefined}
                  title={`${bot.name} · ${caption}`} onClick={action(target)}
                >
                  <BotAvatarImg bot={bot} size={32} status={status} alt="" className="is-still" />
                  <span className="bot-team-row-meta">
                    <strong className="truncate">{bot.name}</strong>
                    <span className="bot-team-focus truncate"
                      data-testid={!searchRoomId && needsCount > 0 ? `bot-team-needs-${id}` : undefined}>
                      {caption}
                    </span>
                  </span>
                </PocketButton>
                {!searchRoomId && failedRooms.filter(roomId => roomId !== target).map(roomId => (
                  <PocketButton key={roomId} variant="ghost" size="sm" className="bot-team-issue"
                    data-member={id} data-room={roomId} data-testid="bot-team-needs-topic"
                    onClick={action(roomId)} aria-label={`${bot.name} · 待处理 · ${indexed.labels.get(roomId)}`}>
                    <span className="truncate">待处理 · {indexed.labels.get(roomId)}</span>
                    <ChevronRight {...PROFILE_ICON} />
                  </PocketButton>
                ))}
              </Fragment>
            );
          })}
          {!query.trim() && preview.totalCount > COMPANION_TEAM_DEFAULT_PREVIEW_LIMIT ? (
            <PocketButton variant="ghost" size="sm" className="bot-team-show-all-btn"
              data-testid="bot-team-show-all-btn" aria-expanded={showAll} onClick={() => setBotRosterShowAll(!showAll)}>
              <span>{showAll ? "收起" : `查看全部（${preview.totalCount}）`}</span>
              {preview.pending > 0 && <span>{preview.pending} 人待处理</span>}
              <ChevronRight {...PROFILE_ICON} className={showAll ? "is-rotated" : undefined} />
            </PocketButton>
          ) : null}
        </div>
      )}

      {groupRooms.length > 0 || entries.length >= 2 ? (
        <button
          type="button"
          className="bot-team-rooms-row"
          data-testid="bot-team-rooms-entry"
          onClick={(e) => openBotRoomSideSurface(groupRooms[0]?.roomId ?? null, captureRowOrigin(e.currentTarget, null))}
        >
          <MessagesSquare {...PROFILE_ICON} />
          <span className="truncate">协作房间{groupRooms.length > 0 ? ` (${groupRooms.length})` : ""}</span>
        </button>
      ) : null}
    </section>
  );
});
