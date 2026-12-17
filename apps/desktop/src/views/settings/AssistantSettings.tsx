import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Sparkles } from "lucide-react";
import { OPENAI_REALTIME_VOICES, type PromptId, type VoiceProviderId } from "@herdr-pocket/protocol";
import {
  PocketBadge,
  PocketButton,
  PocketCard,
  PocketInput,
  PocketSelect,
  PocketTextarea,
  fs,
  useToast,
} from "../../components/PocketUI";
import { AssistantInlineOnboarding } from "../../components/AssistantInlineWorkspace";
import { AssistantReplyEnginePanel } from "../../components/AcpHarnessGridPicker";
import { assistantActionError, assistantConfigStore, loadAssistantConfig, saveAssistantConfig, saveAssistantPrompt } from "../../lib/assistant";
import { SOTA_VOICE_PRESETS, matchVoicePresetId } from "../../lib/voicePresets";
import { ModelsSection } from "./ModelsSection";
import { ProviderMasterDetailWorkbench } from "./ProvidersSection";
import { AssistantMemoryPane } from "./AssistantMemoryPane";
import "../../styles/models.css";

export type AssistantTab = "reply" | "models" | "voice" | "prompts" | "memories";

const TABS: Array<{ id: AssistantTab; label: string }> = [
  { id: "reply", label: "回复方式" },
  { id: "models", label: "服务商与模型" },
  { id: "voice", label: "名字与语音" },
  { id: "prompts", label: "提示词" },
  { id: "memories", label: "记忆" },
];

// Memory has its own entry in the assistant workspace.
const INLINE_TABS: typeof TABS = [
  { id: "reply", label: "回复方式" },
  { id: "models", label: "模型" },
  ...TABS.filter(t => t.id === "voice" || t.id === "prompts"),
];

/** 小羊助理 settings: text models and providers, realtime voice and prompts (stored on the relay). */
export function AssistantSettings({ subTab, onSubTab, replyPanel, drawerModelsPanel }: {
  subTab: AssistantTab;
  onSubTab: (t: AssistantTab) => void;
  replyPanel?: ReactNode;
  drawerModelsPanel?: ReactNode;
}) {
  const toast = useToast();
  const cfg = assistantConfigStore.use((v) => v.config);
  const loading = assistantConfigStore.use((v) => v.loading);
  const prompts = assistantConfigStore.use((v) => v.prompts);

  const [assistantName, setAssistantName] = useState("小羊");
  const [voiceProvider, setVoiceProvider] = useState<VoiceProviderId | "off">("openai-realtime");
  const [voiceUrl, setVoiceUrl] = useState("");
  const [voiceModel, setVoiceModel] = useState("gpt-realtime");
  const [voiceId, setVoiceId] = useState("marin");
  const [voiceKey, setVoiceKey] = useState("");
  const [customVoiceMode, setCustomVoiceMode] = useState(false);
  const [editingPrompt, setEditingPrompt] = useState<{ id: PromptId; text: string } | null>(null);
  const [guideOpen, setGuideOpen] = useState(false);

  const matchedVoicePreset = useMemo(
    () => (customVoiceMode ? "custom" : matchVoicePresetId(voiceProvider, voiceUrl, voiceModel)),
    [customVoiceMode, voiceModel, voiceProvider, voiceUrl],
  );
  const activeVoicePreset = useMemo(
    () => SOTA_VOICE_PRESETS.find((p) => p.id === matchedVoicePreset) ?? SOTA_VOICE_PRESETS[SOTA_VOICE_PRESETS.length - 1]!,
    [matchedVoicePreset],
  );

  useEffect(() => {
    void loadAssistantConfig();
  }, []);

  useEffect(() => {
    if (!cfg) return;
    setAssistantName(cfg.name || "小羊");
    setVoiceProvider(cfg.voice.provider ?? "off");
    setVoiceUrl(cfg.voice.url ?? "");
    setVoiceModel(cfg.voice.model ?? "gpt-realtime");
    setVoiceId(cfg.voice.voice ?? "marin");
    setCustomVoiceMode(false);
  }, [cfg]);

  const applyVoicePreset = (presetId: string) => {
    const preset = SOTA_VOICE_PRESETS.find((p) => p.id === presetId);
    if (!preset) return;
    if (preset.id === "custom") {
      setCustomVoiceMode(true);
      if (voiceProvider === "off") setVoiceProvider("openai-realtime");
      return;
    }
    setCustomVoiceMode(false);
    setVoiceProvider(preset.provider);
    setVoiceUrl(preset.url);
    setVoiceModel(preset.model);
    if (preset.defaultVoice) {
      setVoiceId(preset.defaultVoice);
    } else if (preset.provider === "moss-live" && OPENAI_REALTIME_VOICES.some((v) => v.id === voiceId)) {
      setVoiceId("");
    }
  };

  const saveVoice = async () => {
    if (!cfg) return;
    try {
      await saveAssistantConfig({
        rev: cfg.rev,
        name: assistantName.trim() || "小羊",
        voice:
          voiceProvider === "off"
            ? { provider: null }
            : {
                provider: voiceProvider,
                url: voiceUrl.trim() || undefined,
                model: voiceModel.trim() || undefined,
                voice: voiceId.trim() || undefined,
                ...(voiceKey.trim() ? { apiKey: voiceKey.trim() } : {}),
              },
      });
      setVoiceKey("");
      toast("小羊设置已保存");
    } catch (e) {
      toast(assistantActionError(e, "未能保存更改，请重试"), true);
    }
  };

  return (
    <div className="stack">
      <div className="stack">
        {/* One line per label at every width; a narrow window scrolls the bar sideways (QA U1). */}
        <div className="row" style={{ justifyContent: "space-between", alignItems: "center", gap: 8 }}>
          <div className="segmented assistant-tabs" role="tablist" aria-label="小羊助理设置" style={{ flex: 1 }}>
            {(replyPanel ? INLINE_TABS : TABS).map((t) => (
              <button
                key={t.id}
                role="tab"
                aria-selected={!guideOpen && subTab === t.id}
                className={!guideOpen && subTab === t.id ? "active" : ""}
                onClick={() => {
                  setGuideOpen(false);
                  onSubTab(t.id);
                }}
              >
                {t.label}
              </button>
            ))}
          </div>
          {!replyPanel ? (
            <PocketButton
              size="sm"
              variant={guideOpen ? "primary" : "soft"}
              data-testid="settings-assistant-guide-btn"
              onClick={() => setGuideOpen((v) => !v)}
            >
              <Sparkles size={13} />
              <span>{guideOpen ? "返回设置" : "快速引导"}</span>
            </PocketButton>
          ) : null}
        </div>
        {guideOpen ? (
          <AssistantInlineOnboarding onClose={() => setGuideOpen(false)} onApplied={() => setGuideOpen(false)} />
        ) : null}
        {!guideOpen && subTab === "reply" ? (
          replyPanel ?? <AssistantReplyEnginePanel onOpenModelsTab={() => onSubTab("models")} />
        ) : null}
        {!guideOpen && subTab !== "memories" && subTab !== "reply" ? (
          <div className="faint">
            {subTab === "models" ? "多端同步，改完即时生效" : "多端同步，修改后请点击保存"}
          </div>
        ) : null}

        {!guideOpen && subTab === "models" ? (
          cfg ? (
            drawerModelsPanel ?? (
              <div className="pv-studio-container">
                <ProviderMasterDetailWorkbench cfg={cfg} queuePanel={<ModelsSection cfg={cfg} />} />
              </div>
            )
          ) : (
            <div className="mm-card mm-empty">
              <strong>{loading ? "正在读取小羊的设置…" : "暂时无法读取助理设置"}</strong>
              {loading ? null : (
                <PocketButton size="sm" variant="soft" onClick={() => void loadAssistantConfig()}>
                  再试一次
                </PocketButton>
              )}
            </div>
          )
        ) : null}

        {!guideOpen && subTab === "voice" ? (
          <PocketCard>
            <div className="stack">
              <div style={{ fontWeight: 800, fontSize: fs(15) }}>小羊名字与实时语音服务</div>
              <div className="stack" style={{ gap: 6 }}>
                <label className="faint">助理名称</label>
                <PocketInput value={assistantName} onChange={(e) => setAssistantName(e.target.value)} />
              </div>
              <div className="stack" style={{ gap: 6 }}>
                <label className="faint">选择语音模型</label>
                <PocketSelect
                  ariaLabel="选择语音模型"
                  value={matchedVoicePreset}
                  onValueChange={applyVoicePreset}
                  options={SOTA_VOICE_PRESETS.map((p) => ({
                    value: p.id,
                    label: p.label,
                    badge: p.badge,
                    tone: p.local ? "accent" : "default",
                  }))}
                />
                <div className="faint" style={{ fontSize: fs(12), lineHeight: 1.5 }}>
                  {activeVoicePreset.hint}
                </div>
              </div>
              <div className="stack" style={{ gap: 6 }}>
                <label className="faint">实时语音协议</label>
                <PocketSelect
                  ariaLabel="实时语音协议"
                  value={voiceProvider}
                  onValueChange={(v) => setVoiceProvider(v as VoiceProviderId | "off")}
                  options={[
                    { value: "openai-realtime", label: "OpenAI Realtime 兼容" },
                    { value: "moss-live", label: "MOSS-Live" },
                    { value: "off", label: "关闭语音通话" },
                  ]}
                />
              </div>
              {voiceProvider !== "off" ? (
                <>
                  <div className="stack" style={{ gap: 6 }}>
                    <label className="faint">WebSocket 接入地址</label>
                    <PocketInput
                      mono
                      value={voiceUrl}
                      onChange={(e) => {
                        setCustomVoiceMode(false);
                        setVoiceUrl(e.target.value);
                      }}
                      placeholder="填写语音服务地址"
                    />
                  </div>
                  <div className="stack" style={{ gap: 6 }}>
                    <label className="faint">模型名称</label>
                    <PocketInput
                      mono
                      value={voiceModel}
                      onChange={(e) => {
                        setCustomVoiceMode(false);
                        setVoiceModel(e.target.value);
                      }}
                    />
                  </div>
                  {voiceProvider === "openai-realtime" ? (
                    <div className="stack" style={{ gap: 6 }}>
                      <label className="faint">音色（默认 marin）</label>
                      <div className="row wrap" style={{ gap: 6 }}>
                        {OPENAI_REALTIME_VOICES.map((v) => (
                          <PocketButton
                            key={v.id}
                            size="sm"
                            variant={voiceId === v.id ? "primary" : "ghost"}
                            onClick={() => setVoiceId(v.id)}
                          >
                            {v.label}
                          </PocketButton>
                        ))}
                      </div>
                    </div>
                  ) : null}
                  <div className="stack" style={{ gap: 6 }}>
                    <label className="faint">覆盖语音服务密钥（留空保持当前设置）</label>
                    <PocketInput mono type="password" value={voiceKey} onChange={(e) => setVoiceKey(e.target.value)} placeholder={cfg?.voice.key.set ? `已配密钥 ···${cfg.voice.key.hint || ""}` : "输入新 API Key"} />
                  </div>
                </>
              ) : null}
              <div className="row" style={{ justifyContent: "flex-end" }}>
                <PocketButton disabled={!cfg || loading} onClick={() => void saveVoice()}>保存语音设置</PocketButton>
              </div>
            </div>
          </PocketCard>
        ) : null}

        {!guideOpen && subTab === "prompts" ? (
          <PocketCard>
            <div className="stack">
              <div style={{ fontWeight: 800, fontSize: fs(15) }}>提示词工作台</div>
              {editingPrompt ? (
                <div className="stack">
                  <div className="between">
                    <strong>编辑：{editingPrompt.id}</strong>
                    <div className="row" style={{ gap: 6 }}>
                      <PocketButton size="sm" variant="ghost" onClick={() => setEditingPrompt(null)}>返回</PocketButton>
                      <PocketButton
                        size="sm"
                        variant="soft"
                        onClick={async () => {
                          try {
                            await saveAssistantPrompt(editingPrompt.id, { reset: true });
                            setEditingPrompt(null);
                            toast("已恢复默认提示词");
                          } catch (e) {
                            toast(assistantActionError(e, "未能保存更改，请重试"), true);
                          }
                        }}
                      >
                        恢复默认
                      </PocketButton>
                      <PocketButton
                        size="sm"
                        variant="primary"
                        onClick={async () => {
                          try {
                            await saveAssistantPrompt(editingPrompt.id, { text: editingPrompt.text });
                            setEditingPrompt(null);
                            toast("提示词已保存");
                          } catch (e) {
                            toast(assistantActionError(e, "未能保存更改，请重试"), true);
                          }
                        }}
                      >
                        保存
                      </PocketButton>
                    </div>
                  </div>
                  <PocketTextarea rows={10} mono value={editingPrompt.text} onChange={(e) => setEditingPrompt({ ...editingPrompt, text: e.target.value })} />
                </div>
              ) : (
                <div className="stack" style={{ gap: 8 }}>
                  {prompts.map((p) => (
                    <PocketCard key={p.id} soft>
                      <div className="between wrap">
                        <div>
                          <div className="row" style={{ gap: 8 }}>
                            <strong>{p.title}</strong>
                            {p.edited ? <PocketBadge tone="pink">已改写</PocketBadge> : null}
                          </div>
                          <div className="faint">{p.about}</div>
                        </div>
                        <PocketButton size="sm" variant="soft" onClick={() => setEditingPrompt({ id: p.id, text: p.text })}>
                          编辑
                        </PocketButton>
                      </div>
                    </PocketCard>
                  ))}
                </div>
              )}
            </div>
          </PocketCard>
        ) : null}

        {!guideOpen && subTab === "memories" ? <AssistantMemoryPane /> : null}
      </div>
    </div>
  );
}
