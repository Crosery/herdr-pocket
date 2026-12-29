/**
 * Compact「协作小队」roster section embedded at the top of `.v3-dot-card`,
 * plus reusable 24-avatar pure-white portrait primitives (`BotAvatarImg`,
 * `BotAvatarPickerGrid`) and evidence-only `BotSpawnInlineCard`.
 */
import { memo, useMemo, useState, type CSSProperties, type ReactNode } from "react";
import { ChevronRight, MessagesSquare, Plus, X } from "lucide-react";
import type { BotRoleKind, BotTemplateId } from "@herdr-pocket/protocol";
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
  BOT_ROLE_KIND_LABELS,
  CUSTOM_SPACE_BINDING_VALUE,
  botCollaborationStore,
  buildBotBindingPatch,
  buildSpaceBindingChoices,
} from "../lib/botCollaborationClient";
import {
  applyRosterOrderFreeze,
  botSideSurfaceStore,
  openBotDirectSideSurface,
  openBotRoomSideSurface,
  setBotRosterShowAll,
  type BotSideTransitionOrigin,
} from "../lib/botLifecycle";
import {
  COMPANION_TEAM_DEFAULT_PREVIEW_LIMIT,
  selectCompanionTeamPreview,
  type CompanionTeamSortableEntry,
} from "../lib/assistantStageState";
import { assetUrl } from "../lib/bridge";
import { createProjectBot, projectBotStore, type ExtendedProjectBotRecord } from "../lib/projectBotClient";
import { liveStore, relTime } from "../lib/store";
import { PocketBadge, PocketButton, PocketIconButton, PocketInput, PocketSelect, useToast, type SelectOption } from "./PocketUI";
import "../styles/bot-collaboration.css";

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
  lead?: ReactNode;
  onCloseCard?: () => void;
  onManageTeam?: () => void;
}

interface RosterMemberItem extends CompanionTeamSortableEntry {
  bot: ExtendedProjectBotRecord;
  recentAt: number | null;
}

function stripInlineMarkdownPreview(raw: string): string {
  return raw
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[`*_~]+/g, "")
    .replace(/(^|\s)#+\s*/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

function formatRosterRecency(ts: number): string {
  const diff = Date.now() - ts;
  if (diff < 60_000) return "刚刚";
  return relTime(ts);
}

export const BotTeamRosterSection = memo(function BotTeamRosterSection({
  lead,
  onCloseCard,
  onManageTeam,
}: BotTeamRosterSectionProps = {}) {
  const toast = useToast();
  const overview = projectBotStore.use((s) => s.overview);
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
    () => spaceChoices.map((c) => ({ value: c.value, label: c.label, group: c.group, badge: c.badge })),
    [spaceChoices],
  );

  const showAll = botSideSurfaceStore.use((s) => s.rosterShowAll);
  const anchorBotId = botSideSurfaceStore.use((s) => s.rosterAnchorBotId);
  const rosterOrderSnapshot = botSideSurfaceStore.use((s) => s.rosterOrderSnapshot);
  const returnPulseSeq = botSideSurfaceStore.use((s) => s.returnPulseSeq);
  const [creating, setCreating] = useState(false);

  const [templateId, setTemplateId] = useState<BotTemplateId>("project_pm");
  const [roleKind, setRoleKind] = useState<BotRoleKind>("project");
  const [name, setName] = useState("");
  const [avatarId, setAvatarId] = useState<BotAvatarId>(() => defaultBotAvatarIdForRole("project", "project_pm"));
  const [binding, setBinding] = useState<string>(() => spaceChoices[0]?.value ?? CUSTOM_SPACE_BINDING_VALUE);
  const [repoPath, setRepoPath] = useState<string>(() => spaceChoices[0]?.repoPath ?? "");
  const [submitting, setSubmitting] = useState(false);

  const sortableMembers = useMemo<RosterMemberItem[]>(() => {
    const needsItems = needsYou?.items ?? [];
    return entries.map((entry) => {
      const bot = entry.bot as ExtendedProjectBotRecord;
      const feedNeeds = needsItems.filter((it) => it.botId === bot.projectId && it.urgency === "now").length;
      const needsCount = Math.max(entry.counts?.needs_you ?? 0, feedNeeds);
      const workingCount = entry.counts?.working ?? 0;
      const directRoom = rooms.find((r) => r.kind === "direct" && r.directBotId === bot.projectId);
      const directBusy = Boolean(directRoom?.busy);
      const lastDirectMsg = directRoom?.messages?.at(-1);
      const lastDirectLine = lastDirectMsg?.text ? stripInlineMarkdownPreview(lastDirectMsg.text) : "";
      const roleLabel = bot.roleKind ? (BOT_ROLE_KIND_LABELS[bot.roleKind] ?? bot.roleKind) : "协作助理";
      const taskLine =
        entry.latestNeedsYouItem?.title?.trim() ||
        lastDirectLine ||
        bot.spaceName?.trim() ||
        bot.specialty?.trim() ||
        bot.soulSummary?.trim() ||
        roleLabel;
      const recentAt = lastDirectMsg?.createdAt ?? (entry.latestUpdatedAt && entry.latestUpdatedAt > 1_000_000_000_000 ? entry.latestUpdatedAt : null);
      return {
        projectId: bot.projectId,
        name: bot.name,
        needsCount,
        workingCount,
        directBusy,
        latestUpdatedAt: Math.max(entry.latestUpdatedAt ?? 0, lastDirectMsg?.createdAt ?? 0, bot.updatedAt ?? 0),
        taskLine,
        bot,
        recentAt,
      };
    });
  }, [entries, needsYou, rooms]);

  const orderedAll = useMemo(() => {
    const full = selectCompanionTeamPreview(sortableMembers, Infinity);
    return applyRosterOrderFreeze(full.visible, rosterOrderSnapshot);
  }, [sortableMembers, rosterOrderSnapshot]);

  const preview = useMemo(() => {
    const visible = showAll ? orderedAll : orderedAll.slice(0, COMPANION_TEAM_DEFAULT_PREVIEW_LIMIT);
    return { visible, totalCount: orderedAll.length };
  }, [orderedAll, showAll]);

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

  const applyTemplate = (tplId: BotTemplateId) => {
    const tpl = BOT_PRESET_TEMPLATES.find((t) => t.id === tplId);
    if (!tpl) return;
    setTemplateId(tpl.id);
    setRoleKind(tpl.roleKind);
    setAvatarId(defaultBotAvatarIdForRole(tpl.roleKind, tpl.id));
    if (!name.trim()) setName(tpl.label);
  };

  const openInlineCreate = () => {
    const first = spaceChoices[0];
    setBinding(first?.value ?? CUSTOM_SPACE_BINDING_VALUE);
    setRepoPath(first?.repoPath ?? "");
    setCreating(true);
  };

  const handleCreate = async () => {
    const cleanName = name.trim();
    const chosen = spaceChoices.find((c) => c.value === binding);
    const cleanPath = (chosen && chosen.value !== CUSTOM_SPACE_BINDING_VALUE && chosen.repoPath ? chosen.repoPath : repoPath).trim();
    if (!cleanName) {
      toast("请先填写协作助理名称", true);
      return;
    }
    if (!cleanPath) {
      toast("请先填写工作空间本地路径", true);
      return;
    }
    setSubmitting(true);
    try {
      const tpl = BOT_PRESET_TEMPLATES.find((t) => t.id === templateId);
      const created = await createProjectBot({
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
      toast("添加协作助理失败，请稍后重试", true);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <section className="bot-team-roster" aria-label="协作小队" data-testid="bot-team-roster">
      {lead}
      <div className="bot-team-roster-head">
        <span className="bot-team-roster-title">
          <span>协作小队</span>
          {entries.length > 0 ? <em className="bot-team-count num">{entries.length}</em> : null}
        </span>
        <div className="bot-team-roster-actions">
          {!creating && entries.length > 0 && onManageTeam ? (
            <button
              type="button"
              className="bot-team-head-link"
              data-testid="bot-team-manage-btn"
              onClick={onManageTeam}
            >
              管理
            </button>
          ) : null}
          {!creating && entries.length > 0 ? (
            <PocketIconButton
              size="sm"
              tooltip="添加协作助理"
              aria-label="添加协作助理"
              data-testid="bot-team-add-toggle-btn"
              onClick={openInlineCreate}
            >
              <Plus size={13} aria-hidden="true" />
            </PocketIconButton>
          ) : null}
          {onCloseCard ? (
            <PocketIconButton
              size="sm"
              tooltip="收起资料卡片"
              aria-label="收起资料卡片"
              className="rc-close"
              data-testid="dot-card-close-btn"
              onClick={onCloseCard}
            >
              <X size={14} aria-hidden="true" />
            </PocketIconButton>
          ) : null}
        </div>
      </div>

      {creating ? (
        <div className="bot-team-create-form" data-testid="bot-team-inline-create">
          <div className="bot-preset-pills">
            {BOT_PRESET_TEMPLATES.map((tpl) => (
              <button
                key={tpl.id}
                type="button"
                className={`bot-preset-pill${templateId === tpl.id ? " is-selected" : ""}`}
                onClick={() => applyTemplate(tpl.id)}
              >
                {tpl.label}
              </button>
            ))}
          </div>
          <PocketInput
            value={name}
            placeholder="助理名称（如：产品小兔）"
            data-testid="bot-team-create-name-input"
            onChange={(e) => setName(e.target.value)}
          />
          <PocketSelect
            size="sm"
            ariaLabel="绑定工作空间"
            value={binding}
            options={spaceOptions}
            onValueChange={(v) => {
              setBinding(v);
              const hit = spaceChoices.find((c) => c.value === v);
              if (hit && v !== CUSTOM_SPACE_BINDING_VALUE) setRepoPath(hit.repoPath);
            }}
          />
          {binding === CUSTOM_SPACE_BINDING_VALUE || !(spaceChoices.find((c) => c.value === binding)?.repoPath) ? (
            <PocketInput mono value={repoPath} placeholder="本地空间目录（如：/workspace/demo）" onChange={(e) => setRepoPath(e.target.value)} />
          ) : null}
          <div className="bot-team-picker-label">选择萌系头像（24 款）</div>
          <BotAvatarPickerGrid selectedId={avatarId} onSelect={setAvatarId} testId="bot-team-create-avatar-grid" />
          <div className="bot-team-create-actions">
            <PocketButton
              size="sm"
              variant="ghost"
              data-testid="bot-team-create-cancel-btn"
              onClick={() => setCreating(false)}
            >
              取消
            </PocketButton>
            <PocketButton
              size="sm"
              variant="primary"
              disabled={submitting || !name.trim()}
              data-testid="bot-team-create-submit-btn"
              onClick={() => void handleCreate()}
            >
              {submitting ? "添加中…" : "确认添加"}
            </PocketButton>
          </div>
        </div>
      ) : entries.length === 0 ? (
        <div className="bot-team-empty-state" data-testid="bot-team-empty-state">
          <p className="bot-team-empty-copy">让另一位助理分担一件事。</p>
          <PocketButton
            size="sm"
            variant="soft"
            className="bot-team-empty-btn"
            data-testid="bot-team-empty-add-btn"
            onClick={openInlineCreate}
          >
            <Plus size={13} aria-hidden="true" />
            <span>添加协作助理</span>
          </PocketButton>
        </div>
      ) : (
        <div className="bot-team-list" role="list">
          {preview.visible.map(({ entry, status, statusLabel }, idx) => {
            const { bot, needsCount, taskLine } = entry;
            return (
              <button
                key={bot.projectId}
                type="button"
                role="listitem"
                className={`bot-team-row${returnPulseSeq > 0 && anchorBotId === bot.projectId ? " is-anchor-restored" : ""}`}
                style={{ "--stagger-i": idx } as CSSProperties}
                data-testid={`bot-team-item-${bot.projectId}`}
                data-status={status}
                data-roster-anchor={returnPulseSeq > 0 && anchorBotId === bot.projectId ? "true" : undefined}
                title={bot.specialty ? `${bot.name} · ${bot.specialty}` : bot.name}
                onClick={(e) => openBotDirectSideSurface(bot.projectId, "chat", captureRowOrigin(e.currentTarget, bot.projectId))}
              >
                {lead && <span className="rc-seat mono" aria-hidden="true">{String(idx + 1).padStart(2, "0")}</span>}
                <BotAvatarImg bot={bot} size={28} status={status} alt={bot.name} className="is-still" />
                <span className="bot-team-row-meta">
                  <strong className="truncate">{bot.name}</strong>
                  <span className="truncate">{taskLine}</span>
                </span>
                <span className="bot-team-row-status" data-status={status}>
                  <span className={`bot-team-status-dot is-${status}`} aria-hidden="true" />
                  <span
                    className={`bot-team-status-text${needsCount > 0 ? " is-needs" : ""}`}
                    data-testid={needsCount > 0 ? `bot-team-needs-${bot.projectId}` : undefined}
                  >
                    {needsCount > 1
                      ? `${statusLabel} ${needsCount}`
                      : status === "idle" && entry.recentAt
                        ? formatRosterRecency(entry.recentAt)
                        : statusLabel}
                  </span>
                </span>
              </button>
            );
          })}
          {preview.totalCount > COMPANION_TEAM_DEFAULT_PREVIEW_LIMIT ? (
            <button
              type="button"
              className="bot-team-show-all-btn"
              data-testid="bot-team-show-all-btn"
              onClick={() => setBotRosterShowAll(!showAll)}
            >
              <span>{showAll ? "收起" : `查看全部（${preview.totalCount}）`}</span>
              <ChevronRight size={13} className={showAll ? "is-rotated" : undefined} aria-hidden="true" />
            </button>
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
          <MessagesSquare size={14} aria-hidden="true" />
          <span className="truncate">协作房间 ({groupRooms.length})</span>
          {!lead && <ChevronRight size={13.5} className="bot-team-row-chevron" aria-hidden="true" />}
        </button>
      ) : null}
    </section>
  );
});
