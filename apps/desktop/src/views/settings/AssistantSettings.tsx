import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Sparkles } from "lucide-react";
import { OPENAI_REALTIME_VOICES, type VoiceProviderId } from "@herdr-pocket/protocol";
import {
  PocketButton,
  PocketCard,
  PocketInput,
  PocketSelect,
  fs,
  useToast,
} from "../../components/PocketUI";
import { AssistantInlineOnboarding } from "../../components/AssistantInlineWorkspace";
import { FeishuBotBindingCard } from "../../components/FeishuBotBindingCard";
import { AssistantReplyEnginePanel } from "../../components/AcpHarnessGridPicker";
import { assistantActionError, assistantConfigStore, loadAssistantConfig, saveAssistantConfig } from "../../lib/assistant";
import { SOTA_VOICE_PRESETS, matchVoicePresetId } from "../../lib/voicePresets";
import { ModelsSection } from "./ModelsSection";
import { ProviderMasterDetailWorkbench } from "./ProvidersSection";
import { AssistantMemoryPane } from "./AssistantMemoryPane";
import { AssistantStyleInstructionCard } from "./AssistantStyleInstructionCard";
import "../../styles/models.css";
import "../../styles/assistant-memory-studio.css";

export type AssistantTab = "reply" | "models" | "voice" | "prompts" | "memories";

const TABS: Array<{ id: AssistantTab; label: string }> = [
  { id: "reply", label: "回复方式" },
  { id: "models", label: "服务商与模型" },
  { id: "voice", label: "名字与语音" },
  { id: "memories", label: "记忆" },
];

// Inline drawer keeps its 4-tab layout while memory has a dedicated workspace entry.
const INLINE_TABS: Array<{ id: AssistantTab; label: string }> = [
  { id: "reply", label: "回复方式" },
  { id: "models", label: "模型" },
  { id: "voice", label: "名字与语音" },
  { id: "prompts", label: "提示词" },
];

/** Main assistant settings: reply engine, providers & models, identity/voice + lightweight style rules, and memory studio. */
export function AssistantSettings({ subTab, onSubTab, replyPanel, drawerModelsPanel }: {
  subTab: AssistantTab;
  onSubTab: (t: AssistantTab) => void;
  replyPanel?: ReactNode;
  drawerModelsPanel?: ReactNode;
}) {
  const toast = useToast();
  const cfg = assistantConfigStore.use((v) => v.config);
  const loading = assistantConfigStore.use((v) => v.loading);

  const [assistantName, setAssistantName] = useState("小羊");
  const [voiceProvider, setVoiceProvider] = useState<VoiceProviderId | "off">("openai-realtime");
  const [voiceUrl, setVoiceUrl] = useState("");
  const [voiceModel, setVoiceModel] = useState("gpt-realtime");
  const [voiceId, setVoiceId] = useState("marin");
  const [voiceKey, setVoiceKey] = useState("");
  const [customVoiceMode, setCustomVoiceMode] = useState(false);
  const [guideOpen, setGuideOpen] = useState(false);

  // Smoothly route legacy deep links (`tab="prompts"`) in full settings into the voice tab's style card.
  const effectiveSubTab: AssistantTab = !replyPanel && subTab === "prompts" ? "voice" : subTab;
  const legacyPromptLink = !replyPanel && subTab === "prompts";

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

  const visibleTabs = replyPanel ? INLINE_TABS : TABS;

  return (
    <div className="asst-settings-stack" data-testid="assistant-settings-root">
      <div className="asst-settings-head">
        <div className="segmented assistant-tabs" role="tablist" aria-label="小羊助理设置" style={{ flex: 1 }}>
          {visibleTabs.map((t) => (
            <button
              key={t.id}
              role="tab"
              aria-selected={!guideOpen && effectiveSubTab === t.id}
              className={!guideOpen && effectiveSubTab === t.id ? "active" : ""}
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

      {!guideOpen && effectiveSubTab === "reply" ? (
        replyPanel ?? <AssistantReplyEnginePanel onOpenModelsTab={() => onSubTab("models")} />
      ) : null}

      {!guideOpen && effectiveSubTab === "models" ? (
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

      {!guideOpen && effectiveSubTab === "voice" ? (
        <div className="asst-settings-stack">
          <PocketCard>
            <div className="stack" style={{ gap: 14 }}>
              <div className="asst-settings-card-head">
                <span className="asst-settings-card-title">名字与实时语音</span>
                <span className="asst-settings-card-sub">多端同步 · 修改后点击保存</span>
              </div>

              <div className="asst-voice-grid">
                <div className="asst-voice-field">
                  <label className="faint">助理名称</label>
                  <PocketInput value={assistantName} onChange={(e) => setAssistantName(e.target.value)} />
                </div>

                <div className="asst-voice-field">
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

                <div className="asst-voice-field is-full">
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

                {voiceProvider !== "off" ? (
                  <>
                    <div className="asst-voice-field">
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
                    <div className="asst-voice-field">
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
                      <div className="asst-voice-field is-full">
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
                    <div className="asst-voice-field is-full">
                      <label className="faint">覆盖语音服务密钥（留空保持当前设置）</label>
                      <PocketInput
                        mono
                        type="password"
                        value={voiceKey}
                        onChange={(e) => setVoiceKey(e.target.value)}
                        placeholder={cfg?.voice.key.set ? `已存密钥 ···${cfg.voice.key.hint || ""}` : "输入新 API Key"}
                      />
                    </div>
                  </>
                ) : null}
              </div>

              <div className="row" style={{ justifyContent: "flex-end" }}>
                <PocketButton disabled={!cfg || loading} onClick={() => void saveVoice()}>
                  保存名字与语音
                </PocketButton>
              </div>
            </div>
          </PocketCard>

          <AssistantStyleInstructionCard defaultExpanded={legacyPromptLink} />

          <FeishuBotBindingCard
            targetKind="main"
            assistantName={assistantName}
            assistantDesc="日常规划、跨机调度与提醒"
            onAssistantNameSynced={setAssistantName}
          />
        </div>
      ) : null}

      {!guideOpen && replyPanel && effectiveSubTab === "prompts" ? (
        <AssistantStyleInstructionCard standalone />
      ) : null}

      {!guideOpen && effectiveSubTab === "memories" ? <AssistantMemoryPane /> : null}
    </div>
  );
}
