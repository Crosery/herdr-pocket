/**
 * Companion Phone OS "设置" pushed subpages (native single-column mobile experience):
 * - reply:  回复方式 (PhoneReplySettingsSubPage)
 * - models: 服务商与模型 (PhoneModelsProvidersSubPage with in-place provider drill-in)
 * - voice:  名字与语音 (Top avatar selector + identity + realtime voice toggle + style card)
 * - guide:  快速引导 (2 步选好回复引擎与日常习惯)
 */
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronLeft, Mic, Plus, Sparkles } from "lucide-react";
import { OPENAI_REALTIME_VOICES, type VoiceProviderId } from "@herdr-pocket/protocol";
import {
  assistantActionError,
  assistantConfigStore,
  loadAssistantConfig,
  saveAssistantConfig,
} from "../lib/assistant";
import {
  COMPANION_CHARACTERS,
  addCustomAvatarImage,
  assistantAvatarStore,
  resolveCompanionCharacter,
  resolveCustomAvatarDataUrl,
  setAssistantAvatarId,
  setAssistantCustomName,
} from "../lib/assistantAvatarStore";
import { assetUrl } from "../lib/bridge";
import type { AssistantConfigDeepLink, PhoneSettingsSubPage } from "../lib/phoneNavigation";
import { SOTA_VOICE_PRESETS, matchVoicePresetId } from "../lib/voicePresets";
import { AssistantReplyEnginePanel } from "./AcpHarnessGridPicker";
import { AssistantInlineOnboarding } from "./AssistantInlineWorkspace";
import { PhoneModelsProvidersSubPage } from "./PhoneModelsProvidersSubPage";
import { PhoneReplySettingsSubPage } from "./PhoneReplySettingsSubPage";
import { PocketButton, PocketInput, PocketSelect, PocketSwitch, fs, useToast } from "./PocketUI";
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

function resizeAvatarUpload(file: File): Promise<string | null> {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onerror = () => resolve(null);
    reader.onload = () => {
      const src = typeof reader.result === "string" ? reader.result : "";
      if (!src) {
        resolve(null);
        return;
      }
      const img = new Image();
      img.onerror = () => resolve(null);
      img.onload = () => {
        const size = 256;
        const canvas = document.createElement("canvas");
        canvas.width = size;
        canvas.height = size;
        const ctx = canvas.getContext("2d");
        if (!ctx) {
          resolve(null);
          return;
        }
        const side = Math.min(img.width, img.height);
        ctx.drawImage(
          img,
          Math.max(0, (img.width - side) / 2),
          Math.max(0, (img.height - side) / 2),
          side,
          side,
          0,
          0,
          size,
          size,
        );
        try {
          const webp = canvas.toDataURL("image/webp", 0.9);
          resolve(webp.startsWith("data:image/webp") ? webp : canvas.toDataURL("image/png"));
        } catch {
          resolve(null);
        }
      };
      img.src = src;
    };
    reader.readAsDataURL(file);
  });
}

/**
 * Native mobile "名字与语音" panel:
 * 1. Top circular avatar preview + horizontal character avatar selector + name input.
 * 2. Grouped realtime voice switch, protocol/preset selectors, endpoint, timbre chips, and key.
 * 3. Speaking style & custom instruction card.
 */
export function AssistantVoiceIdentityPanel({
  expandStyle = false,
}: {
  expandStyle?: boolean;
}) {
  const toast = useToast();
  const cfg = assistantConfigStore.use((v) => v.config);
  const loading = assistantConfigStore.use((v) => v.loading);
  const avatarId = assistantAvatarStore.use((s) => s.avatarId);
  const customAvatars = assistantAvatarStore.use((s) => s.customAvatars);
  const uploadInputRef = useRef<HTMLInputElement | null>(null);

  const [assistantName, setAssistantName] = useState("小羊");
  const [voiceProvider, setVoiceProvider] = useState<VoiceProviderId | "off">("openai-realtime");
  const [voiceUrl, setVoiceUrl] = useState("");
  const [voiceModel, setVoiceModel] = useState("gpt-realtime");
  const [voiceId, setVoiceId] = useState("marin");
  const [voiceKey, setVoiceKey] = useState("");
  const [customVoiceMode, setCustomVoiceMode] = useState(false);

  const activeChar = resolveCompanionCharacter(avatarId);
  const customSrc = resolveCustomAvatarDataUrl(avatarId);
  const activeAvatarSrc = customSrc || assetUrl(activeChar.previewAsset);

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

  const handleUploadAvatar = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    const dataUrl = await resizeAvatarUpload(file);
    if (dataUrl) {
      addCustomAvatarImage(dataUrl);
      toast("已更换助理头像");
    }
  };

  const saveVoice = async () => {
    if (!cfg) return;
    const cleanName = assistantName.trim() || "小羊";
    try {
      await saveAssistantConfig({
        rev: cfg.rev,
        name: cleanName,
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
      setAssistantCustomName(cleanName, { immediate: true });
      setVoiceKey("");
      toast("名字与语音设置已保存");
    } catch (e) {
      toast(assistantActionError(e, "未能保存更改，请重试"), true);
    }
  };

  const voiceEnabled = voiceProvider !== "off";

  return (
    <div className="pso-native-stack" data-testid="phone-voice-identity-panel">
      {/* Group 1: Avatar Picker & Identity */}
      <div className="pso-group">
        <div className="pso-group-label">头像与称呼</div>
        <div className="pso-card pso-identity-hero">
          <div className="pso-identity-preview">
            <span className="pso-identity-avatar">
              <img src={activeAvatarSrc} alt={assistantName || "小羊"} draggable={false} />
            </span>
            <strong className="pso-identity-name truncate">{assistantName.trim() || "小羊"}</strong>
            <small className="pso-identity-hint">点下方头像立即切换</small>
          </div>

          <input
            ref={uploadInputRef}
            type="file"
            accept="image/png,image/jpeg,image/webp,image/gif"
            style={{ display: "none" }}
            onChange={(e) => void handleUploadAvatar(e)}
          />

          <div
            className="pso-avatar-strip"
            role="listbox"
            aria-label="选择助理头像"
            data-testid="phone-voice-avatar-strip"
          >
            <button
              type="button"
              className="pso-avatar-opt is-upload"
              aria-label="上传自定义头像"
              title="上传本地图片"
              onClick={() => uploadInputRef.current?.click()}
            >
              <Plus size={16} aria-hidden="true" />
            </button>
            {COMPANION_CHARACTERS.map((ch) => {
              const selected = avatarId === ch.id;
              return (
                <button
                  key={ch.id}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  aria-label={`选择头像 ${ch.name}`}
                  className={`pso-avatar-opt${selected ? " is-selected" : ""}`}
                  onClick={() => setAssistantAvatarId(ch.id)}
                >
                  <img src={assetUrl(ch.previewAsset)} alt={ch.name} draggable={false} />
                  {selected ? (
                    <span className="pso-avatar-check" aria-hidden="true">
                      <Check size={10} strokeWidth={3} />
                    </span>
                  ) : null}
                </button>
              );
            })}
            {customAvatars.map((item) => {
              const selected = avatarId === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  aria-label="选择自定义头像"
                  className={`pso-avatar-opt${selected ? " is-selected" : ""}`}
                  onClick={() => setAssistantAvatarId(item.id)}
                >
                  <img src={item.dataUrl} alt="自定义头像" draggable={false} />
                  {selected ? (
                    <span className="pso-avatar-check" aria-hidden="true">
                      <Check size={10} strokeWidth={3} />
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>

          <div className="pso-field">
            <label className="pso-field-label">助理名称</label>
            <PocketInput
              data-testid="phone-voice-name-input"
              value={assistantName}
              onChange={(e) => setAssistantName(e.target.value)}
              placeholder="输入助理昵称"
            />
          </div>
        </div>
      </div>

      {/* Group 2: Realtime Voice Settings */}
      <div className="pso-group">
        <div className="pso-group-label">实时语音</div>
        <div className="pso-card pso-list-card">
          <div className="pso-switch-row">
            <span className="pso-row-ic is-lav" aria-hidden="true">
              <Mic size={15} />
            </span>
            <div className="pso-row-copy">
              <strong>开启实时语音通话</strong>
              <small>{voiceEnabled ? "可在聊天顶栏一键发起语音通话" : "当前已关闭语音通话"}</small>
            </div>
            <PocketSwitch
              checked={voiceEnabled}
              label="开启实时语音通话"
              onCheckedChange={(on) => setVoiceProvider(on ? "openai-realtime" : "off")}
            />
          </div>

          {voiceEnabled ? (
            <div className="pso-form-inset">
              <div className="pso-field">
                <label className="pso-field-label">实时语音协议</label>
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

              <div className="pso-field">
                <label className="pso-field-label">选择语音模型</label>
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
                <span className="pso-field-hint" style={{ fontSize: fs(11.5) }}>
                  {activeVoicePreset.hint}
                </span>
              </div>

              <div className="pso-field">
                <label className="pso-field-label">WebSocket 接入地址</label>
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

              <div className="pso-field">
                <label className="pso-field-label">模型名称</label>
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
                <div className="pso-field">
                  <label className="pso-field-label">音色（默认 marin）</label>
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

              <div className="pso-field">
                <label className="pso-field-label">服务密钥（留空保持当前设置）</label>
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
            </div>
          ) : null}

          <div className="pso-form-save-foot">
            <PocketButton
              variant="primary"
              className="pso-full-btn"
              data-testid="phone-voice-save-btn"
              disabled={!cfg || loading}
              onClick={() => void saveVoice()}
            >
              保存名字与语音
            </PocketButton>
          </div>
        </div>
      </div>

      {/* Group 3: Speaking Style & Instructions */}
      <div className="pso-group">
        <div className="pso-group-label">表达偏好</div>
        <AssistantStyleInstructionCard defaultExpanded={expandStyle} />
      </div>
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
          <ChevronLeft size={16} aria-hidden="true" />
          <span>设置</span>
        </button>
        <h2 className="pso-sub-title truncate">{SUBPAGE_TITLES[subPage]}</h2>
        <span className="pso-sub-spacer" aria-hidden="true" />
      </header>

      <div className="pso-sub-scroll" ref={scrollRef}>
        {subPage === "reply" ? (
          <PhoneReplySettingsSubPage onOpenModelsTab={() => onNavigate("models")} />
        ) : null}

        {subPage === "models" ? (
          cfg ? (
            <PhoneModelsProvidersSubPage
              cfg={cfg}
              onSwitchToReplyTab={() => onNavigate("reply")}
            />
          ) : (
            <div className="pso-card pso-inline-empty">
              <strong>{loading ? "正在读取助理设置…" : "暂时无法读取助理设置"}</strong>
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
