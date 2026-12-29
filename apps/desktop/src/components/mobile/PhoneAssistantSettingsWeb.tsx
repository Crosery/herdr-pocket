import { useEffect, useState, type ReactNode } from "react";
import { BookOpen, ChevronDown, ChevronRight, Code, Pencil, Plus, SlidersHorizontal, Trash2, UserRound } from "lucide-react";
import {
  ASSISTANT_MEMORY_LIMITS,
  engineSummary,
  PHONE_PRESETS,
  PROFILE_PROMPT_LIMIT,
  PROFILE_SECTIONS,
  type AssistantMemoryNode,
  type ProfileSection,
  type PromptView,
} from "@herdr-pocket/protocol";
import {
  acquireAssistantMemoryWatch, assistantConfigStore, assistantMemoryStore,
  createAssistantMemory, deleteAssistantMemory, loadAssistantConfig, loadAssistantMemories,
  saveAssistantPrompt, updateAssistantMemory,
} from "../../lib/assistant";
import { availableThemes, setActiveTheme, themeStore } from "../../lib/themes";
import { PocketButton, PocketIconButton, PocketSelect, PocketTextarea, useToast } from "../PocketUI";
import { IdentityFields, PhonePortrait, ProfileInput, SaveNote } from "./PhoneIdentityWeb";
import { FeishuBotBindingCard } from "../FeishuBotBindingCard";
import { PhoneEngineWeb } from "./PhoneEngineWeb";
import { usePhoneProfile, type PhoneProfile } from "./usePhoneProfile";

export type AssistantTool = "models" | "memories" | "plugins" | "quotas" | "voice";
type OpenTool = (tool: AssistantTool) => void;

export function PhoneColorPresets({ more }: { more: () => void }) {
  const state = themeStore.use(s => s);
  const options = availableThemes(state).map(({ pack }) => ({
    value: pack.id,
    label: PHONE_PRESETS.find(item => item.id === pack.id)?.name ?? pack.nameZh,
  }));
  return (
    <div className="hp-color" data-testid="phone-presets">
      <div className="phone-choice" role="group" aria-label="常用配色">
        {PHONE_PRESETS.map(item => (
          <PocketButton variant="ghost" key={item.id} aria-pressed={item.id === state.activeId}
            data-testid={`preset-${item.id}`} onClick={() => setActiveTheme(item.id)}>
            {item.name}
          </PocketButton>
        ))}
      </div>
      <div className="hp-color-more">
        <PocketSelect value={state.activeId} ariaLabel="选择当前配色主题" options={options} onValueChange={setActiveTheme} />
        <PocketButton variant="soft" onClick={more}>更多主题</PocketButton>
      </div>
    </div>
  );
}

type Entry = { action: "create" } | { action: "edit" | "delete"; node: AssistantMemoryNode };

function Memories({ profile, more }: { profile: PhoneProfile; more: OpenTool }) {
  const [entry, setEntry] = useState<Entry | null>(null);
  const [fact, setFact] = useState("");
  const [busy, setBusy] = useState(false);
  const { nodes, loaded, error } = assistantMemoryStore.use(s => s);
  const toast = useToast();
  useEffect(() => {
    const release = acquireAssistantMemoryWatch();
    void loadAssistantMemories();
    return release;
  }, []);
  // A phone-sized preview, not a separate index or copy of the memory store.
  const preview = [...nodes].sort((a, b) => Number(b.pinned) - Number(a.pinned)).slice(0, 3);
  const submit = async () => {
    if (!entry || busy) return;
    setBusy(true);
    try {
      if (entry.action === "create") {
        await createAssistantMemory({ fact: fact.trim(), authority: "owner", pinned: true, category: "偏好" });
      } else {
        const latest = assistantMemoryStore.get().nodes.find(n => n.id === entry.node.id);
        if (!latest || latest.fact !== entry.node.fact) throw new Error("这条记忆刚刚有变动，请重新打开");
        if (entry.action === "edit") await updateAssistantMemory(entry.node.id, { fact: fact.trim() });
        else await deleteAssistantMemory(entry.node.id);
      }
      setEntry(null);
    } catch (e) {
      toast((e as Error).message, true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="hp-fields">
      <ProfileInput profile={profile} field="address" />
      <ProfileInput profile={profile} field="habits" />
      <SaveNote profile={profile} />
      <div className="hp-line">
        <strong>关键记忆</strong>
        <PocketButton variant="soft" size="sm" disabled={!!entry || !loaded} onClick={() => { setFact(""); setEntry({ action: "create" }); }}>
          <Plus size={16} />添加记忆
        </PocketButton>
      </div>
      {entry ? (
        <div className="hp-fields hp-memory-editor">
          {entry.action === "delete" ? (
            <div role="alert">删除这条记忆？<p>{entry.node.fact}</p></div>
          ) : (
            <PocketTextarea aria-label="记忆内容" rows={3} value={fact} maxLength={ASSISTANT_MEMORY_LIMITS.maxFactChars}
              disabled={busy} onChange={e => setFact(e.currentTarget.value)} placeholder="例如：每次周报附上任务链接" />
          )}
          <div className="hp-line">
            <PocketButton variant="ghost" disabled={busy} onClick={() => setEntry(null)}>取消</PocketButton>
            <PocketButton variant={entry.action === "delete" ? "danger" : "primary"}
              disabled={busy || (entry.action !== "delete" && !fact.trim())} onClick={() => void submit()}>
              {entry.action === "delete" ? "确认删除" : "保存记忆"}
            </PocketButton>
          </div>
        </div>
      ) : error ? (
        <PocketButton variant="soft" onClick={() => void loadAssistantMemories()}>重试加载记忆</PocketButton>
      ) : !loaded ? <small>正在读取记忆…</small> : preview.length === 0 ? <small>还没有记忆</small> : (
        <div className="hp-memories">
          {preview.map(node => (
            <div key={node.id} className="hp-memory-row">
              <span>{node.fact}</span>
              <PocketIconButton tooltip="编辑记忆" onClick={() => { setFact(node.fact); setEntry({ action: "edit", node }); }}>
                <Pencil size={17} />
              </PocketIconButton>
              <PocketIconButton tooltip="删除记忆" onClick={() => setEntry({ action: "delete", node })}>
                <Trash2 size={17} />
              </PocketIconButton>
            </div>
          ))}
        </div>
      )}
      <PocketButton variant="ghost" onClick={() => more("memories")}>全部记忆与关联<ChevronRight size={16} /></PocketButton>
    </div>
  );
}

function EditOriginal({ prompt }: { prompt: PromptView }) {
  const toast = useToast();
  const [draft, setDraft] = useState<{ original: string; next: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [resetting, setResetting] = useState(false);
  async function apply(reset: boolean) {
    setBusy(true);
    try {
      if (!await loadAssistantConfig()) throw new Error("刷新失败，原文没有改动");
      const latest = assistantConfigStore.get().prompts.find(p => p.id === prompt.id);
      if (!latest || latest.text !== (draft?.original ?? prompt.text)) throw new Error("原文已在别处修改，请取消后重新编辑");
      await saveAssistantPrompt(prompt.id, reset ? { reset: true } : { text: draft?.next });
      setDraft(null);
      setResetting(false);
      toast(reset ? "已恢复默认原文" : "原文已保存");
    } catch (e) {
      toast((e as Error).message, true);
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <PocketTextarea
        aria-label="提示词原文" value={draft?.next ?? prompt.text} rows={6}
        maxLength={PROFILE_PROMPT_LIMIT} disabled={busy || resetting}
        onChange={e => setDraft({ original: draft?.original ?? prompt.text, next: e.currentTarget.value })}
      />
      {resetting ? <small>恢复默认会清除这一段的自定义内容，确认恢复？</small> : null}
      <div className="hp-line">
        {draft || resetting ? (
          <PocketButton disabled={busy} variant="ghost" onClick={() => { setDraft(null); setResetting(false); }}>取消</PocketButton>
        ) : (
          <PocketButton disabled={!prompt.edited || busy} variant="ghost" onClick={() => setResetting(true)}>恢复默认</PocketButton>
        )}
        <PocketButton disabled={busy || (!resetting && !draft?.next.trim())} variant={resetting ? "danger" : "primary"} onClick={() => void apply(resetting)}>
          {resetting ? "确认恢复" : "保存原文"}
        </PocketButton>
      </div>
    </>
  );
}

function Originals({ profile }: { profile: PhoneProfile }) {
  const { prompts } = profile;
  const [id, setId] = useState("");
  const prompt = prompts.find(p => p.id === id) ?? prompts[0];
  return (
    <div className="hp-fields hp-original">
      {prompt ? (
        <>
          <PocketSelect ariaLabel="选择提示词" options={prompts.map(p => ({ label: p.title, value: p.id }))}
            value={prompt.id} onValueChange={setId} />
          <EditOriginal key={prompt.id} prompt={prompt} />
        </>
      ) : <PocketButton onClick={() => void loadAssistantConfig()}>重新读取原文</PocketButton>}
    </div>
  );
}

export function PhoneAssistantSettingsWeb({ more }: { more: OpenTool }) {
  const profile = usePhoneProfile();
  const [section, setSection] = useState<ProfileSection | "original" | null>("identity");
  const rows: Array<[ProfileSection, ReactNode, string]> = [
    ["identity", profile.values.avatar ? <PhonePortrait id={profile.values.avatar} /> : <UserRound size={20} />, profile.values.name],
    ["memory", <BookOpen size={20} />, profile.values.address || "称呼、习惯与关键记忆"],
    ["model", <SlidersHorizontal size={20} />, engineSummary(profile.cfg)],
  ];
  const isWriting = profile.state.phase === "saving" || profile.state.phase === "pending";
  return (
    <div className="hp-settings" data-testid="assistant-core">
      {rows.map(([key, icon, summary]) => (
        <section key={key} className="hp-block" data-testid={`core-${key}`}>
          <PocketButton variant="ghost" className="hp-block-heading" aria-expanded={section === key}
            onClick={() => setSection(section === key ? null : key)}>
            <span className="hp-section-icon">{icon}</span>
            <strong>{PROFILE_SECTIONS[key]}</strong>
            {section !== key ? <small className="truncate">{summary}</small> : null}
            <ChevronDown size={17} aria-hidden />
          </PocketButton>
          {section === key ? (
            <div className="hp-section-body">
              {key === "identity" ? (
                <>
                  <IdentityFields profile={profile} />
                  <FeishuBotBindingCard
                    targetKind="main"
                    compact
                    assistantName={profile.values.name || "小羊"}
                    assistantDesc={profile.values.style}
                    onAssistantNameSynced={name => profile.journal.edit("name", name)}
                  />
                </>
              ) :
                key === "memory" ? <Memories profile={profile} more={more} /> :
                <PhoneEngineWeb cfg={profile.cfg} more={more} />}
            </div>
          ) : null}
        </section>
      ))}
      <PocketButton className="hp-advanced" variant="ghost" disabled={isWriting} aria-expanded={section === "original"}
        onClick={() => setSection(section === "original" ? null : "original")}>
        <Code size={16} />高级提示词原文<ChevronDown size={15} />
      </PocketButton>
      {section === "original" ? <Originals profile={profile} /> : null}
    </div>
  );
}
