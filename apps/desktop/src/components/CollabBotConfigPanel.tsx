import { useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, BookOpen, Bot, CalendarClock, Check, CircleUser, Clock3, Fingerprint, FolderKanban, Plus, Route, ShieldCheck, Trash2, X } from "lucide-react";
import { BOT_DAILY_TIME_RE, BOT_SPECIALTY_MAX_CHARS, PROJECT_BOT_LIMITS as limits, resolveBotLinkedSpaces, type CollabBotLinkedSpace } from "@herdr-pocket/protocol";
import { PocketButton, PocketIconButton, PocketInput, PocketModal, PocketSwitch, PocketTextarea, useToast } from "./PocketUI";
import { PocketArrival, PocketDisclosure, PocketMotionScope } from "./PocketMotion";
import { BotAvatarImg, BotAvatarPickerGrid } from "./BotTeamRosterSection";
import { resolveBotAvatarId, type BotAvatarId } from "../lib/botAvatars";
import { createBotRoomMessageRequestId } from "../lib/botCollaborationClient";
import { projectBotStore, requestEnterLinkedSpace } from "../lib/projectBotClient";
import { CollabModelFields, canApplyBotModel, modelName } from "./CollabBotModelControls";
import { CollabBotLinkedSpaceChips, CollabBotSpacePicker } from "./CollabBotSpacePicker";
import { FeishuBotBindingCard } from "./FeishuBotBindingCard";
import { collabClient, type CollabBotRoutine, type CollabBotSettings, type CollabBotChanges } from "./collabBotClient";
import "../styles/collab-bot-stage.css";

type Confirm = "discard" | "delete" | "forget" | { removeRoutine: string };
const descriptions = {
  discard: ["放弃本次编辑？", "未保存的改动会丢失，已保存的档案不会改变。", "放弃编辑"],
  delete: ["删除这位助理？", "将永久删除全部话题、记忆、工作笔记、巡检和绑定。已经投递到其他会话的任务不会撤回。", "确认删除"],
  forget: ["确认清空内容？", "保存后，已清空的长期记忆或工作笔记将无法恢复。其余内容不受影响。", "确认忘记并保存"],
  routine: ["移除这项巡检？", "仅在保存档案后停止，已有的报告仍留在话题里。", "移除巡检"],
} as const;

function ConfirmChange({ intent, name, busy, cancel, approve }: {
  intent: Confirm; name: string; busy: boolean; cancel: () => void; approve: () => void;
}) {
  const [value, setValue] = useState("");
  const intentKey = typeof intent === "string" ? intent : "routine";
  const [title, subtitle, action] = descriptions[intentKey];
  const isDelete = intent === "delete";
  const isDangerTone = isDelete || intent === "forget";
  return <PocketModal
    open
    title={title}
    subtitle={isDelete ? undefined : subtitle}
    icon={isDelete ? <Trash2 size={18} /> : <AlertTriangle size={18} />}
    tone={isDangerTone ? "danger" : "warn"}
    width={440}
    className="cb-modal cb-confirm-modal"
    onOpenChange={open => { if (!open && !busy) cancel(); }}
  >
    {isDelete && <>
      <div className="cb-confirm-impact" role="note">
        <strong>此操作不可撤销</strong>
        <span>将永久删除全部话题、专属记忆、工作笔记、巡检与绑定；已经投递到其他会话的任务不会撤回。</span>
      </div>
      <label className="cb-field">
        <span>请输入<code className="cb-confirm-token">{name}</code>确认删除</span>
        <PocketInput
          aria-label="确认助理名称"
          autoComplete="off"
          autoFocus
          placeholder={`输入「${name}」`}
          value={value}
          onChange={e => setValue(e.currentTarget.value)}
        />
      </label>
    </>}
    <div className="cb-actions cb-confirm-actions">
      <PocketButton variant="ghost" disabled={busy} onClick={cancel}>取消</PocketButton>
      <PocketButton variant="danger" disabled={busy || (isDelete && !confirmsName(value, name))} onClick={approve}>{action}</PocketButton>
    </div>
  </PocketModal>;
}

function Toggle({ title, description, checked, change }: {
  title: string; description?: string; checked: boolean; change: (enabled: boolean) => void;
}) {
  return <label className="cb-line cb-toggle">
    <span>{title}{description && <small>{description}</small>}</span>
    <PocketSwitch label={title} checked={checked} onCheckedChange={change} />
  </label>;
}

function RoutineEditor({ routine: r, update, remove }: {
  routine: CollabBotRoutine; update: (patch: Partial<CollabBotRoutine>) => void; remove: () => void;
}) {
  return <PocketArrival className="cb-routine">
    <div className="cb-line">
      <Clock3 size={16} />
      <span>每日</span>
      <PocketInput aria-label="每日巡检时间" className="cb-time" value={r.time} placeholder="时:分"
        maxLength={5} onChange={e => update({ time: e.currentTarget.value })} />
      <PocketSwitch label="启用这项巡检" checked={r.enabled} onCheckedChange={enabled => update({ enabled })} />
      <PocketIconButton tooltip="移除巡检" aria-label="移除巡检" onClick={remove}><X size={16} /></PocketIconButton>
    </div>
    <label className="cb-field"><span>时区</span>
      <PocketInput aria-label="巡检时区" value={r.timeZone} onChange={e => update({ timeZone: e.currentTarget.value })} />
    </label>
    <PocketTextarea rows={2} aria-label="巡检任务" placeholder="要检查什么？希望看到怎样的汇报？"
      maxLength={limits.maxSummaryChars} value={r.prompt} onChange={e => update({ prompt: e.currentTarget.value })} />
  </PocketArrival>;
}

export function CollabIdentity({ name, specialty, avatarId, change }: {
  name: string; specialty: string; avatarId: BotAvatarId;
  change: (fields: Partial<{ name: string; specialty: string; avatarId: BotAvatarId }>) => void;
}) {
  return <>
    <div className="cb-line cb-identity">
      <BotAvatarImg avatarId={avatarId} size={48} />
      <label className="cb-field"><span>助理名称</span>
        <PocketInput aria-label="助理名称" autoComplete="off" placeholder="给助理取个名字" value={name}
          maxLength={limits.maxNameChars} onChange={e => change({ name: e.currentTarget.value })} />
      </label>
    </div>
    <label className="cb-field"><span>专业方向</span>
      <PocketInput aria-label="专业方向" placeholder="例如：检查边界条件和回归风险" value={specialty}
        maxLength={BOT_SPECIALTY_MAX_CHARS} onChange={e => change({ specialty: e.currentTarget.value })} />
    </label>
    <PocketDisclosure title="选择头像" icon={<CircleUser size={18} />}>
      <BotAvatarPickerGrid selectedId={avatarId} onSelect={next => change({ avatarId: next })} />
    </PocketDisclosure>
  </>;
}

export function collabProfileDraft(
  { bot, profile, chatModel }: CollabBotSettings,
  fallback: BotAvatarId,
  fallbackSpaces?: readonly CollabBotLinkedSpace[],
) {
  const linkedSpaces = bot.linkedSpaces !== undefined
    ? resolveBotLinkedSpaces(bot)
    : fallbackSpaces !== undefined
      ? resolveBotLinkedSpaces({ linkedSpaces: fallbackSpaces })
      : resolveBotLinkedSpaces(bot);
  return {
    name: bot.name, specialty: bot.specialty ?? "", avatarId: bot.avatarId ? resolveBotAvatarId(bot) : fallback,
    skills: (bot.skills ?? []).join("、"), linkedSpaces, soul: profile.soul, memory: profile.memory, notes: profile.notes,
    routines: profile.routines, model: chatModel, limit: String(bot.dailyTurnLimit ?? 0),
    read: bot.allowedTools?.includes("read_project_progress") !== false,
  };
}

function validRoutine(r: CollabBotRoutine) {
  if (!BOT_DAILY_TIME_RE.test(r.time) || !r.prompt.trim()) return false;
  try { new Intl.DateTimeFormat("en", { timeZone: r.timeZone.trim() }); return true; }
  catch { return false; }
}

type ProfileDraft = ReturnType<typeof collabProfileDraft>;

export function confirmsName(value: string, name: string) {
  return !!name && value.trim() === name;
}

export function needsForgetConfirmation(original: ProfileDraft, draft: ProfileDraft) {
  return (["memory", "notes"] as const).some(field => !!original[field] && !draft[field].trim());
}

/** Controlled fields are independent of the modal lifecycle and transport. */
export function CollabProfileFields({ botId, draft, update, addRoutine, setConfirm, onJumpSpace }: {
  botId?: string; draft: ProfileDraft; update: (fields: Partial<ProfileDraft>) => void;
  addRoutine: () => void; setConfirm: (intent: Confirm) => void;
  onJumpSpace?: (space: CollabBotLinkedSpace) => void;
}) {
  const spaceSummary = draft.linkedSpaces.length
    ? `已关联 ${draft.linkedSpaces.length} 个空间 · ${draft.linkedSpaces.map(sp => sp.spaceName).slice(0, 2).join("、")}${draft.linkedSpaces.length > 2 ? " 等" : ""}`
    : "可选 · 关联后自动掌握空间与活跃会话状态";
  return <>
    <CollabIdentity name={draft.name} specialty={draft.specialty} avatarId={draft.avatarId} change={update} />
    <div className="cb-section cb-space-card" data-section="SPACES">
      <div className="cb-space-card-head">
        <FolderKanban size={18} aria-hidden="true" />
        <div className="cb-space-card-meta">
          <strong>关联空间</strong>
          <small>{spaceSummary}</small>
        </div>
      </div>
      {draft.linkedSpaces.length > 0 ? (
        <CollabBotLinkedSpaceChips spaces={draft.linkedSpaces} botName={draft.name} onJumpSpace={onJumpSpace} />
      ) : null}
      <CollabBotSpacePicker
        compact
        hideHeader
        value={draft.linkedSpaces}
        onChange={linkedSpaces => update({ linkedSpaces })}
        testIdPrefix="collab-profile-space-picker"
      />
    </div>
    <PocketDisclosure title="模型与权限" icon={<Route size={18} />} description={modelName(draft.model) || "选择执行方式"}>
      <Toggle title="启用助理" checked={draft.model.enabled} change={enabled => update({ model: { ...draft.model, enabled } })}
        description="停用后保留会话，暂停新任务和巡检。" />
      <CollabModelFields value={draft.model} change={model => update({ model })} />
      <label className="cb-field"><span>每日轮数</span>
        <PocketInput aria-label="每日轮数" inputMode="numeric" value={draft.limit} onChange={e => update({ limit: e.currentTarget.value })} />
        <small>按世界时零点重置。填 0 表示不限轮数，巡检也计入预算。</small>
      </label>
      <Toggle title="允许读取项目进度" checked={draft.read} change={read => update({ read })}
        description="只读，不会授权操作终端或其他电脑。" />
    </PocketDisclosure>
    <PocketDisclosure title="工作原则与技能" sectionId="SOUL" icon={<Fingerprint size={18} />} description="性格与擅长 · 决定回复风格与专长">
      <label className="cb-field"><span>工作原则与回复风格</span>
        <PocketTextarea rows={4} aria-label="工作原则与回复风格" maxLength={limits.maxSummaryChars} value={draft.soul}
          placeholder="例如：先给结论，再列出证据和不确定的部分。" onChange={e => update({ soul: e.currentTarget.value })} />
      </label>
      <label className="cb-field"><span>擅长的技能</span>
        <PocketInput aria-label="擅长的技能" placeholder="用顿号分隔，例如：审阅、核对、提炼" value={draft.skills} onChange={e => update({ skills: e.currentTarget.value })} />
        <small>描述技能不会额外授予工具权限。</small>
      </label>
    </PocketDisclosure>
    <PocketDisclosure title="专属记忆与笔记" sectionId="MEMORY" icon={<BookOpen size={18} />} description="专属记忆 · 只在这位助理的直聊中使用">
      {(["memory", "notes"] as const).map(key => {
        const label = key === "memory" ? "长期记忆" : "工作笔记";
        return <div className="cb-field" key={key}>
          <div className="cb-line"><span>{label}</span>
            <PocketButton variant="ghost" className="cb-danger" disabled={!draft[key]} aria-label={"忘记" + label}
              onClick={() => update({ [key]: "" })}>忘记</PocketButton>
          </div>
          <PocketTextarea rows={3} aria-label={label} value={draft[key]} maxLength={limits.maxSummaryChars}
            onChange={e => update({ [key]: e.currentTarget.value })} />
        </div>;
      })}
      <small>清空后保存时会再次确认。不要在这里填写密码或密钥。</small>
    </PocketDisclosure>
    <PocketDisclosure title="每日巡检" sectionId="Routines" icon={<CalendarClock size={18} />} description="定时巡检 · 报告单独保留在话题里">
      {draft.routines.map(r => <RoutineEditor key={r.id} routine={r}
        update={patch => update({ routines: draft.routines.map(old => old.id === r.id ? { ...old, ...patch } : old) })}
        remove={() => setConfirm({ removeRoutine: r.id })} />)}
      <PocketButton variant="soft" disabled={draft.routines.length >= limits.maxBots} onClick={addRoutine}>
        <Plus size={16} />添加巡检
      </PocketButton>
    </PocketDisclosure>
    {botId ? (
      <PocketDisclosure title="连接 · 飞书机器人" sectionId="FEISHU" icon={<Bot size={18} />} description="独立飞书连接 · 私聊与项目群自主协作">
        <FeishuBotBindingCard
          targetKind="project"
          botId={botId}
          assistantName={draft.name}
          assistantDesc={draft.specialty}
          compact
          onAssistantNameSynced={name => update({ name })}
        />
      </PocketDisclosure>
    ) : null}
    <div className="cb-line cb-privacy"><ShieldCheck size={16} /><small>权限、预算和话题仅属于这位助理。</small></div>
    <PocketButton className="cb-danger" variant="ghost" onClick={() => setConfirm("delete")}><Trash2 size={16} />删除这位助理</PocketButton>
  </>;
}

function Editor({ initial, onClose, onSaved, onRemoved }: {
  initial: CollabBotSettings; onClose: () => void; onSaved?: (next: CollabBotSettings) => void; onRemoved?: () => void;
}) {
  const id = initial.bot.projectId;
  const client = useMemo(() => collabClient(id), [id]);
  const fallback = projectBotStore.use(s => s.overview?.projects.find(p => p.bot.projectId === id)?.bot);
  const [original] = useState(() =>
    collabProfileDraft(initial, resolveBotAvatarId(fallback), fallback ? resolveBotLinkedSpaces(fallback) : undefined),
  );
  const [draft, setDraft] = useState(original);
  const [confirm, setConfirm] = useState<Confirm>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const root = useRef<HTMLDivElement>(null);
  const toast = useToast();
  const dirty = JSON.stringify(draft) !== JSON.stringify(original);
  function update(fields: Partial<typeof draft>) {
    setError("");
    setDraft(current => ({ ...current, ...fields }));
  }
  function close() {
    if (busy) return;
    if (dirty) setConfirm("discard"); else onClose();
  }
  function addRoutine() {
    const local = Intl.DateTimeFormat().resolvedOptions().timeZone;
    update({ routines: [...draft.routines, {
      id: createBotRoomMessageRequestId("routine"), enabled: true, prompt: "", time: "", timeZone: local || "UTC",
    }] });
  }
  async function save(intent?: Confirm) {
    if (busy || !client.current()) return;
    if (intent === "discard") { onClose(); return; }
    if (typeof intent === "object") {
      update({ routines: draft.routines.filter(r => r.id !== intent.removeRoutine) });
      setConfirm(undefined);
      return;
    }
    const { name, specialty, model, notes, memory, soul, read, routines, limit, avatarId } = draft;
    const skills = [...new Set(draft.skills.split(/[、,，\n]/u).map(v => v.trim()).filter(Boolean))];
    if (intent !== "delete") {
      if (!name.trim()) return setError("请填写助理名称");
      if (!canApplyBotModel(model)) return setError("请补全执行方式和模型");
      if (!/^\d+$/u.test(limit) || !Number.isSafeInteger(Number(limit))) return setError("每日轮数应为非负整数");
      if (skills.length > limits.maxBots || skills.some(s => s.length > limits.maxNameChars)) return setError("技能过多或单项过长");
      if (!routines.every(validRoutine)) return setError("请填写巡检内容、有效时区和 24 小时时间，例如 09:30");
      if (intent !== "forget" && needsForgetConfirmation(original, draft)) {
        setConfirm("forget"); return;
      }
    }
    setBusy(true);
    setError("");
    try {
      if (intent === "delete") {
        await client.remove(initial);
        if (!client.sameSession()) return;
        toast("已删除助理和专属资料");
        onRemoved?.();
      } else {
        const changes: CollabBotChanges = {
          revision: initial.profile.revision, name: name.trim(), specialty: specialty.trim(), skills,
          linkedSpaces: draft.linkedSpaces, soul, notes, memory,
          ...(avatarId !== original.avatarId && { avatarId }),
          dailyTurnLimit: Number(limit), allowedTools: read ? ["read_project_progress"] : [],
          routines, ...model, ...(intent === "forget" && { confirmForget: true }),
        };
        const saved = await client.save(changes);
        if (!client.current()) return;
        onSaved?.(saved);
        toast("已保存，所有话题将使用新设置");
      }
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : "未能保存档案");
      setConfirm(undefined);
    } finally { setBusy(false); }
  }
  return <PocketModal open onOpenChange={value => { if (!value) close(); }} width={560}
    className="cb-modal cb-editor" title="能力档案" subtitle="这位助理的设置独立生效，不会改变主助理。">
    <PocketMotionScope anchor={root}>
      <div className="cb-fields cb-scroll" ref={root} data-testid="collab-profile" inert={busy}>
        <CollabProfileFields {...{ botId: id, draft, update, addRoutine, setConfirm }}
          onJumpSpace={sp => { onClose(); requestEnterLinkedSpace(sp, draft.name); }} />
      </div>
      {error && <small className="cb-error" role="alert">{error}</small>}
      <div className="cb-actions">
        <PocketButton variant="ghost" disabled={busy} onClick={close}>取消</PocketButton>
        <PocketButton disabled={!dirty || busy} onClick={() => void save()}><Check size={16} />保存档案</PocketButton>
      </div>
      {confirm && <ConfirmChange intent={confirm} name={initial.bot.name} busy={busy} cancel={() => setConfirm(undefined)} approve={() => void save(confirm)} />}
    </PocketMotionScope>
  </PocketModal>;
}

export function CollabBotConfigPanel({ botId, onClose, onSaved, onRemoved }: {
  botId: string; onClose: () => void; onSaved?: (next: CollabBotSettings) => void; onRemoved?: () => void;
}) {
  const [initial, setInitial] = useState<CollabBotSettings>();
  const [error, setError] = useState(false);
  const [reload, setReload] = useState(0);
  const client = useMemo(() => collabClient(botId), [botId, reload]);
  useEffect(() => {
    let current = true;
    setError(false);
    void client.load().then(value => { if (current) setInitial(value); })
      .catch(() => { if (current) setError(true); });
    return () => { current = false; };
  }, [client]);
  if (initial?.bot.projectId === botId) return <Editor key={botId} initial={initial} onClose={onClose} onSaved={onSaved} onRemoved={onRemoved} />;
  return <PocketModal open title="能力档案" subtitle={error ? "暂时无法读取档案，请检查连接和服务版本。" : "正在读取档案"}
    className="cb-modal" onOpenChange={open => { if (!open) onClose(); }}>
    {error && <PocketButton onClick={() => setReload(n => n + 1)}>重新读取</PocketButton>}
  </PocketModal>;
}
