import { useEffect, useMemo, useRef, useState } from "react";
import { Activity, ChevronRight, MessagesSquare, Plus, Trash2, Users } from "lucide-react";
import { resolveBotLinkedSpaces, type CollabBotLinkedSpace } from "@herdr-pocket/protocol";
import { loadProjectBotOverview, projectBotStore } from "../lib/projectBotClient";
import { defaultBotAvatarIdForRole } from "../lib/botAvatars";
import { botCollaborationStore, openBotActivityPanel } from "../lib/botCollaborationClient";
import { BotAvatarImg } from "./BotTeamRosterSection";
import { CollabIdentity } from "./CollabBotConfigPanel";
import { CollabBotDeleteModal } from "./CollabBotDeleteModal";
import { CollabBotSpacePicker } from "./CollabBotSpacePicker";
import { buildUniqueTopicMenuLabels, createIndependentBot } from "./collabBotClient";
import { PocketButton, PocketIconButton, PocketInput, PocketModal } from "./PocketUI";
import { PocketArrival, PocketMotionScope } from "./PocketMotion";

export function CollabRosterButton({ onClick }: { onClick: () => void }) {
  return <PocketIconButton className="cb-team-btn" aria-label="协作助理列表" tooltip="协作助理列表" onClick={onClick}>
    <Users size={16} />
  </PocketIconButton>;
}

export function CollabBotRoster({ close, enter, create = false }: {
  close: () => void; enter: (id: string, roomId?: string) => void; create?: boolean;
}) {
  const bots = projectBotStore.use(s => s.overview?.projects);
  const rooms = botCollaborationStore.use(s => s.rooms);
  const loading = projectBotStore.use(s => s.loading);
  const [creating, setCreating] = useState(create);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [query, setQuery] = useState("");
  const [deleteTarget, setDeleteTarget] = useState<{ id: string; name: string } | null>(null);
  const [draft, setDraft] = useState<{
    name: string; specialty: string; avatarId: ReturnType<typeof defaultBotAvatarIdForRole>; linkedSpaces: CollabBotLinkedSpace[];
  }>({ name: "", specialty: "", avatarId: defaultBotAvatarIdForRole("specialist"), linkedSpaces: [] });
  const filteredBots = useMemo(() => {
    const list = bots ?? [];
    const q = query.trim().toLowerCase();
    return list.flatMap(({ bot }) => {
      const linked = resolveBotLinkedSpaces(bot);
      const hits: { bot: typeof bot; topic?: string; roomId?: string }[] = [];
      if (!q || [bot.name, bot.specialty, bot.spaceName, ...linked.map(sp => sp.spaceName)].some(text => text?.toLowerCase().includes(q))) {
        hits.push({ bot });
      }
      if (q) {
        const topics = rooms.filter(r => r.kind === "direct" && r.directBotId === bot.projectId && r.topicName?.toLowerCase().includes(q));
        for (const topic of buildUniqueTopicMenuLabels(topics)) hits.push({ bot, topic: topic.displayLabel, roomId: topic.roomId });
      }
      return hits;
    });
  }, [bots, query, rooms]);
  const root = useRef<HTMLDivElement>(null);
  const current = useRef(true);
  useEffect(() => {
    current.current = true;
    void loadProjectBotOverview();
    return () => { current.current = false; };
  }, []);
  const submit = async () => {
    if (saving || !draft.name.trim()) return;
    if (bots?.some(({ bot }) => bot.name === draft.name.trim())) { setError("已经有同名助理，请换一个名字"); return; }
    setSaving(true);
    try {
      const bot = await createIndependentBot(draft.name, draft.specialty, draft.avatarId, draft.linkedSpaces);
      if (current.current) enter(bot.projectId);
    } catch (e) { setError(e instanceof Error ? e.message : "未能创建助理"); }
    finally { setSaving(false); }
  };
  function back() {
    if (saving) return;
    setError("");
    if (creating && !create) setCreating(false);
    else close();
  }
  return <PocketModal open width={500} title={creating ? "新建协作助理" : "协作助理"}
    subtitle={creating ? "可按需关联已有工作空间，创建后可以单独选择模型并补充工作原则。" : "选择一位助理开始单独对话。"}
    className="cb-modal" onOpenChange={v => { if (!v) back(); }}>
    <PocketMotionScope anchor={root}>
      {!creating && bots?.length ? (
        <PocketInput
          type="search"
          aria-label="搜索协作助理"
          placeholder="按名称、专长、空间或话题搜索…"
          value={query}
          onChange={e => setQuery(e.currentTarget.value)}
        />
      ) : null}
      <div ref={root} className="cb-scroll cb-fields">
        {creating ? <>
          <CollabIdentity name={draft.name} specialty={draft.specialty} avatarId={draft.avatarId}
            change={fields => setDraft(old => ({ ...old, ...fields }))} />
          <CollabBotSpacePicker
            compact
            disabled={saving}
            value={draft.linkedSpaces}
            onChange={linkedSpaces => setDraft(old => ({ ...old, linkedSpaces }))}
            testIdPrefix="collab-create-space-picker"
          />
        </>
          : bots?.length ? (
            filteredBots.length ? filteredBots.map(({ bot, topic, roomId }) => {
              const linked = resolveBotLinkedSpaces(bot);
              const spaceMeta = linked.length ? `关联 ${linked.map(sp => sp.spaceName).slice(0, 2).join("、")}${linked.length > 2 ? ` 等 ${linked.length} 个空间` : ""}` : "";
              const sub = topic ? "话题 · " + topic : [bot.specialty, spaceMeta].filter(Boolean).join(" · ") || "协作助理";
              return <PocketArrival interactive key={bot.projectId + ":" + (roomId ?? "")}>
                <div className="cb-member-row">
                  <PocketButton variant="ghost" className="cb-member" onClick={() => enter(bot.projectId, roomId)}>
                    <BotAvatarImg bot={bot} size={36} />
                    <span><strong>{bot.name}</strong><small>{sub}</small></span>
                    <ChevronRight size={16} />
                  </PocketButton>
                  {!topic ? (
                    <PocketIconButton
                      className="cb-member-delete"
                      data-testid={`collab-roster-delete-${bot.projectId}`}
                      aria-label={`删除${bot.name}`}
                      tooltip={`删除${bot.name}`}
                      onClick={() => setDeleteTarget({ id: bot.projectId, name: bot.name })}
                    >
                      <Trash2 size={15} />
                    </PocketIconButton>
                  ) : null}
                </div>
              </PocketArrival>;
            }) : <small>没有匹配的协作助理</small>
          ) : <small>{loading ? "正在读取助理" : "还没有协作助理。可以先新建一位。"}</small>}
      </div>
      {error && <small role="alert" className="cb-error">{error}</small>}
      <div className="cb-actions">
        {!creating && <PocketButton variant="ghost" className="cb-activity-link" onClick={() => {
          close();
          openBotActivityPanel(null, "overview");
        }}><Activity size={16} />助理动态</PocketButton>}
        <PocketButton variant="ghost" disabled={saving} onClick={back}>{creating && !create ? "返回列表" : "取消"}</PocketButton>
        {creating ? <PocketButton disabled={!draft.name.trim() || saving} onClick={submit}><MessagesSquare size={16} />创建并直聊</PocketButton>
          : <PocketButton onClick={() => setCreating(true)}><Plus size={16} />新建助理</PocketButton>}
      </div>
      {deleteTarget ? (
        <CollabBotDeleteModal
          botId={deleteTarget.id}
          botName={deleteTarget.name}
          onClose={() => setDeleteTarget(null)}
        />
      ) : null}
    </PocketMotionScope>
  </PocketModal>;
}
