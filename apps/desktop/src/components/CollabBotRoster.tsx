import { useEffect, useRef, useState } from "react";
import { Activity, ChevronRight, MessagesSquare, Plus, Users } from "lucide-react";
import { loadProjectBotOverview, projectBotStore } from "../lib/projectBotClient";
import { defaultBotAvatarIdForRole } from "../lib/botAvatars";
import { openBotActivityPanel } from "../lib/botCollaborationClient";
import { BotAvatarImg } from "./BotTeamRosterSection";
import { CollabIdentity } from "./CollabBotConfigPanel";
import { createIndependentBot } from "./collabBotClient";
import { PocketButton, PocketIconButton, PocketModal } from "./PocketUI";
import { PocketArrival, PocketMotionScope } from "./PocketMotion";

export function CollabRosterButton({ onClick }: { onClick: () => void }) {
  return <PocketIconButton className="cb-team-btn" aria-label="协作助理列表" tooltip="协作助理列表" onClick={onClick}>
    <Users size={16} />
  </PocketIconButton>;
}

export function CollabBotRoster({ close, enter, create = false }: {
  close: () => void; enter: (id: string) => void; create?: boolean;
}) {
  const bots = projectBotStore.use(s => s.overview?.projects);
  const loading = projectBotStore.use(s => s.loading);
  const [creating, setCreating] = useState(create);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [draft, setDraft] = useState({ name: "", specialty: "", avatarId: defaultBotAvatarIdForRole("specialist") });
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
      const bot = await createIndependentBot(draft.name, draft.specialty, draft.avatarId);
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
  return <PocketModal open width={480} title={creating ? "新建协作助理" : "协作助理"}
    subtitle={creating ? "无需绑定项目。创建后可以单独选择模型，再补充工作原则。" : "选择一位助理开始单独对话。"}
    className="cb-modal" onOpenChange={v => { if (!v) back(); }}>
    <PocketMotionScope anchor={root}>
      <div ref={root} className="cb-scroll cb-fields">
        {creating ? <CollabIdentity {...draft} change={fields => setDraft(old => ({ ...old, ...fields }))} />
          : bots?.length ? bots.map(({ bot }) => <PocketArrival interactive key={bot.projectId}>
            <PocketButton variant="ghost" className="cb-member" onClick={() => enter(bot.projectId)}>
              <BotAvatarImg bot={bot} size={36} />
              <span><strong>{bot.name}</strong><small>{bot.specialty || bot.spaceName || "协作助理"}</small></span>
              <ChevronRight size={16} />
            </PocketButton>
          </PocketArrival>) : <small>{loading ? "正在读取助理" : "还没有协作助理。可以先新建一位。"}</small>}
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
    </PocketMotionScope>
  </PocketModal>;
}
