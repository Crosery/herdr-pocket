/**
 * Companion Phone OS "设置" pushed subpages (zero capability loss from retired
 * desktop Settings > 小羊助理):
 * - reply:  回复方式 (电脑智能体 ACP vs API 模型、模型与思考强度、备用链、自动整理)
 * - models: 服务商与模型 (主备模型队列、添加/测速/排序 + 接口服务商增删改测)
 * - voice:  名字与语音 (助理名称、实时语音协议/预设/地址/音色/密钥 + 说话风格与补充指令)
 * - guide:  快速引导 (2 步选好回复引擎与每日自动整理)
 */
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { ChevronLeft, Sparkles } from "lucide-react";
import { OPENAI_REALTIME_VOICES, type VoiceProviderId } from "@herdr-pocket/protocol";
import {
  assistantActionError,
  assistantConfigStore,
  loadAssistantConfig,
  saveAssistantConfig,
} from "../lib/assistant";
import type { AssistantConfigDeepLink, PhoneSettingsSubPage } from "../lib/phoneNavigation";
import { SOTA_VOICE_PRESETS, matchVoicePresetId } from "../lib/voicePresets";
import { AssistantDrawerModelsQuickPanel, AssistantReplyEnginePanel } from "./AcpHarnessGridPicker";
import { AssistantInlineOnboarding } from "./AssistantInlineWorkspace";
import { PocketButton, PocketCard, PocketInput, PocketSelect, fs, useToast } from "./PocketUI";
import { AssistantMemoryPane } from "../views/settings/AssistantMemoryPane";
import { AssistantStyleInstructionCard } from "../views/settings/AssistantStyleInstructionCard";
import { ModelsSection } from "../views/settings/ModelsSection";
import { ProviderMasterDetailWorkbench } from "../views/settings/ProvidersSection";
import "../styles/models.css";
import "../styles/assistant-memory-studio.css";
import "../styles/phone-settings-os.css";

const SUBPAGE_TITLES: Record<PhoneSettingsSubPage, string> = {
  reply: "回复方式",
  models: "服务商与模型",
  voice: "名字与语音",
  guide: "快速引导",
};

/**
 * Identity, realtime voice settings, and style instructions card.
 * Single-column responsive layout designed for both Companion Phone OS (286-306px)
 * and mobile web settings without horizontal overflow or native controls.
 */
export function AssistantVoiceIdentityPanel({
  expandStyle = false,
}: {
  expandStyle?: boolean;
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

  const matchedVoicePreset = useMemo(
    () => (customVoiceMode ? "custom" : matchVoicePresetId(voiceProvider, voiceUrl, voiceModel)),
    [customVoiceMode, voiceModel, voiceProvider, voiceUrl],
  );
  const activeVoicePreset = useMemo(
    () =>
      SOTA_VOICE_PRESETS.find((p) => p.id === matchedVoicePreset) ??
      SOTA_VOICE_PRESETS[SOTA_VOICE_PRESETS.length - 1]!,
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
    } else if (
      preset.provider === "moss-live" &&
      OPENAI_REALTIME_VOICES.some((v) => v.id === voiceId)
    ) {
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
    <div className="pso-voice-stack" data-testid="phone-voice-identity-panel">
      <PocketCard>
        <div className="pso-voice-card-body">
          <div className="asst-settings-card-head">
            <span className="asst-settings-card-title">名字与实时语音</span>
            <span className="asst-settings-card-sub">多端同步 · 修改后点击保存</span>
          </div>

          <div className="pso-voice-form">
            <div className="pso-voice-field">
              <label className="faint">助理名称</label>
              <PocketInput
                data-testid="phone-voice-name-input"
                value={assistantName}
                onChange={(e) => setAssistantName(e.target.value)}
              />
            </div>

            <div className="pso-voice-field">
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

            <div className="pso-voice-field">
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
              <div className="faint" style={{ fontSize: fs(11.5), lineHeight: 1.48 }}>
                {activeVoicePreset.hint}
              </div>
            </div>

            {voiceProvider !== "off" ? (
              <>
                <div className="pso-voice-field">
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
                <div className="pso-voice-field">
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
                  <div className="pso-voice-field">
                    <label className="faint">音色（默认 marin）</label>
                    <div className="pso-voice-chips">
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
                <div className="pso-voice-field">
                  <label className="faint">覆盖语音服务密钥（留空保持当前设置）</label>
                  <PocketInput
                    mono
                    type="password"
                    value={voiceKey}
                    onChange={(e) => setVoiceKey(e.target.value)}
                    placeholder={
                      cfg?.voice.key.set
                        ? `已存密钥 ···${cfg.voice.key.hint || ""}`
                        : "输入新 API Key"
                    }
                  />
                </div>
              </>
            ) : null}
          </div>

          <div className="pso-voice-save-row">
            <PocketButton
              data-testid="phone-voice-save-btn"
              disabled={!cfg || loading}
              onClick={() => void saveVoice()}
            >
              保存名字与语音
            </PocketButton>
          </div>
        </div>
      </PocketCard>

      <AssistantStyleInstructionCard defaultExpanded={expandStyle} />
    </div>
  );
}

/**
 * Companion Phone OS pushed subpage for "设置".
 * Keeps every control inside the phone screen with 1-click Back reversibility.
 */
export const AssistantPhoneConfigSubPage = memo(function AssistantPhoneConfigSubPage({
  subPage,
  onNavigate,
  onBack,
}: {
  subPage: PhoneSettingsSubPage;
  onNavigate: (next: PhoneSettingsSubPage) => void;
  onBack: () => void;
}) {
  const cfg = assistantConfigStore.use((v) => v.config);
  const loading = assistantConfigStore.use((v) => v.loading);
  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    void loadAssistantConfig();
  }, []);

  useEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [subPage]);

  return (
    <section
      className="ap-page pso-page pso-subpage"
      data-testid={`phone-settings-subpage-${subPage}`}
      data-subpage={subPage}
      aria-label={SUBPAGE_TITLES[subPage]}
    >
      <header className="pso-sub-head">
        <button
          type="button"
          className="pso-sub-back"
          data-testid="phone-settings-subpage-back"
          onClick={onBack}
        >
          <ChevronLeft size={15} aria-hidden="true" />
          <span>设置</span>
        </button>
        <h2 className="pso-sub-title truncate">{SUBPAGE_TITLES[subPage]}</h2>
        <span className="pso-sub-spacer" aria-hidden="true" />
      </header>

      <div className="pso-sub-scroll" ref={scrollRef}>
        {subPage === "reply" ? (
          <AssistantReplyEnginePanel onOpenModelsTab={() => onNavigate("models")} />
        ) : null}

        {subPage === "models" ? (
          cfg ? (
            <AssistantDrawerModelsQuickPanel
              cfg={cfg}
              onSwitchToReplyTab={() => onNavigate("reply")}
            />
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

        {subPage === "voice" ? <AssistantVoiceIdentityPanel /> : null}

        {subPage === "guide" ? (
          <AssistantInlineOnboarding
            onClose={onBack}
            onApplied={onBack}
            onOpenModels={() => onNavigate("models")}
          />
        ) : null}
      </div>
    </section>
  );
});

const MOBILE_TABS: ReadonlyArray<{ id: "reply" | "models" | "voice" | "memories"; label: string }> = [
  { id: "reply", label: "回复方式" },
  { id: "models", label: "服务商与模型" },
  { id: "voice", label: "名字与语音" },
  { id: "memories", label: "记忆" },
];

/**
 * Mobile H5 / HarmonyOS narrow settings sub-pane sharing the exact same sub-panels.
 */
export function MobileAssistantConfigPanel({
  subTab,
  onSubTab,
}: {
  subTab: AssistantConfigDeepLink;
  onSubTab: (next: AssistantConfigDeepLink) => void;
}) {
  const cfg = assistantConfigStore.use((v) => v.config);
  const loading = assistantConfigStore.use((v) => v.loading);
  const [guideOpen, setGuideOpen] = useState(subTab === "guide");

  useEffect(() => {
    void loadAssistantConfig();
  }, []);

  useEffect(() => {
    if (subTab === "guide") setGuideOpen(true);
    else setGuideOpen(false);
  }, [subTab]);

  const effectiveTab = subTab === "prompts" ? "voice" : subTab === "guide" ? "reply" : subTab;

  return (
    <div className="pso-mobile-config-stack" data-testid="mobile-assistant-config-root">
      <div className="pso-mobile-config-head">
        <div
          className="segmented pso-mobile-config-tabs"
          role="tablist"
          aria-label="助理设置"
          style={{ flex: 1 }}
        >
          {MOBILE_TABS.map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={!guideOpen && effectiveTab === t.id}
              className={!guideOpen && effectiveTab === t.id ? "active" : ""}
              onClick={() => {
                setGuideOpen(false);
                onSubTab(t.id);
              }}
            >
              {t.label}
            </button>
          ))}
        </div>
        <PocketButton
          size="sm"
          variant={guideOpen ? "primary" : "soft"}
          data-testid="mobile-assistant-guide-btn"
          onClick={() => setGuideOpen((v) => !v)}
        >
          <Sparkles size={13} />
          <span>{guideOpen ? "返回设置" : "快速引导"}</span>
        </PocketButton>
      </div>

      {guideOpen ? (
        <AssistantInlineOnboarding
          onClose={() => setGuideOpen(false)}
          onApplied={() => setGuideOpen(false)}
          onOpenModels={() => {
            setGuideOpen(false);
            onSubTab("models");
          }}
        />
      ) : null}

      {!guideOpen && effectiveTab === "reply" ? (
        <AssistantReplyEnginePanel onOpenModelsTab={() => onSubTab("models")} />
      ) : null}

      {!guideOpen && effectiveTab === "models" ? (
        cfg ? (
          <div className="pv-studio-container">
            <ProviderMasterDetailWorkbench cfg={cfg} queuePanel={<ModelsSection cfg={cfg} />} />
          </div>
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

      {!guideOpen && effectiveTab === "voice" ? (
        <AssistantVoiceIdentityPanel expandStyle={subTab === "prompts"} />
      ) : null}

      {!guideOpen && effectiveTab === "memories" ? <AssistantMemoryPane /> : null}
    </div>
  );
}
