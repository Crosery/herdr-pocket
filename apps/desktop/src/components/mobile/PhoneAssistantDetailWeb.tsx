import { useState } from "react";
import { voiceCatalogFor, type AssistantConfigView, type VoiceProviderId } from "@herdr-pocket/protocol";
import { assistantActionError, assistantConfigStore, loadAssistantConfig, saveAssistantConfig } from "../../lib/assistant";
import { SOTA_VOICE_PRESETS, matchVoicePresetId } from "../../lib/voicePresets";
import { AssistantMemoryPane } from "../../views/settings/AssistantMemoryPane";
import { ModelsSection } from "../../views/settings/ModelsSection";
import { ProviderMasterDetailWorkbench } from "../../views/settings/ProvidersSection";
import { PocketButton, PocketCard, PocketInput, PocketSelect, useToast } from "../PocketUI";

/** A drill-down never reopens the desktop tab strip or a second name editor.
 * Back returns to the same section, including its scroll position. */
export function PhoneAssistantDetailWeb({ detail }: { detail: "memories" | "models" | "voice" }) {
  const cfg = assistantConfigStore.use(v => v.config);
  if (detail === "memories") return <AssistantMemoryPane drawerMode />;
  if (!cfg) return <PocketButton onClick={() => void loadAssistantConfig()}>重新读取设置</PocketButton>;
  if (detail === "models") {
    return (
      <div className="pv-studio-container">
        <ProviderMasterDetailWorkbench cfg={cfg} queuePanel={<ModelsSection cfg={cfg} />} />
      </div>
    );
  }
  return <VoiceService cfg={cfg} />;
}

function voiceForm({ rev, voice }: AssistantConfigView) {
  const provider: VoiceProviderId | "off" = voice.provider ?? "off";
  const url = voice.url ?? "";
  const model = voice.model ?? "";
  return { rev, provider, url, model, preset: matchVoicePresetId(provider, url, model), voice: voice.voice ?? "" };
}

function VoiceService({ cfg }: { cfg: AssistantConfigView }) {
  const toast = useToast();
  const [draft, setDraft] = useState<ReturnType<typeof voiceForm> | null>(null);
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const form = draft ?? voiceForm(cfg);
  const on = form.provider !== "off";
  const change = (patch: Partial<typeof form>) => setDraft({ ...form, ...patch });
  const clear = () => { setDraft(null); setKey(""); };
  const applyPreset = (id: string) => {
    const preset = SOTA_VOICE_PRESETS.find(v => v.id === id);
    if (!preset) return;
    if (id === "custom") {
      change({ preset: id });
      return;
    }
    // Do not carry a typed credential or incompatible voice across services.
    setKey("");
    change({
      preset: id, url: preset.url, model: preset.model, provider: preset.provider,
      voice: preset.defaultVoice ?? (form.provider === preset.provider ? form.voice : ""),
    });
  };
  const save = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await saveAssistantConfig({
        rev: form.rev,
        voice: form.provider === "off" ? { provider: null } : {
          provider: form.provider,
          url: form.url.trim() || null,
          model: form.model.trim() || null,
          voice: form.voice || null,
          ...(key.trim() ? { apiKey: key.trim() } : {}),
        },
      });
      clear();
      toast("语音设置已保存");
    } catch (e) {
      toast(assistantActionError(e, "语音设置未保存"), true);
      await loadAssistantConfig();
    } finally { setBusy(false); }
  };

  const voices = form.provider === "off" ? [] : voiceCatalogFor(form.provider).voices.map(v => ({ value: v.id, label: v.label }));
  if (form.voice && !voices.some(v => v.value === form.voice)) voices.unshift({ value: form.voice, label: form.voice });
  return (
    <PocketCard>
      <div className="hp-fields hp-voice" data-testid="phone-voice-service">
        <div className="hp-field">
          <span>实时语音协议</span>
          <PocketSelect ariaLabel="实时语音协议" value={form.provider} disabled={busy}
            options={[{ value: "off", label: "关闭语音通话" },
              ...Array.from(new Set(SOTA_VOICE_PRESETS.map(p => p.provider)), value => ({ value, label: value }))]}
            onValueChange={value => {
              setKey("");
              const provider = SOTA_VOICE_PRESETS.find(p => p.provider === value)?.provider;
              if (!provider || provider === cfg.voice.provider) change({ ...voiceForm(cfg), provider: provider ?? "off" });
              else change({ provider, url: "", model: "", voice: "", preset: "custom" });
            }} />
        </div>
        {on ? (
          <>
            <div className="hp-field">
              <span>语音模型预设</span>
              <PocketSelect ariaLabel="语音模型预设" value={form.preset} onValueChange={applyPreset} disabled={busy}
                options={SOTA_VOICE_PRESETS.filter(p => p.provider === form.provider || p.id === "custom")
                  .map(p => ({ value: p.id, label: p.label }))} />
            </div>
            <label className="hp-field">
              <span>语音服务地址</span>
              <PocketInput value={form.url} disabled={busy} autoComplete="off" placeholder="使用默认地址"
                onChange={e => { setKey(""); change({ url: e.currentTarget.value, preset: "custom" }); }} />
            </label>
            <label className="hp-field">
              <span>模型名称</span>
              <PocketInput value={form.model} disabled={busy} autoComplete="off" placeholder="使用默认模型"
                onChange={e => change({ model: e.currentTarget.value, preset: "custom" })} />
            </label>
            <div className="hp-field">
              <span>通话音色</span>
              <PocketSelect ariaLabel="通话音色" value={form.voice} disabled={busy}
                options={[{ value: "", label: "默认音色" }, ...voices]} onValueChange={voice => change({ voice })} />
            </div>
            <label className="hp-field">
              <span>服务密钥</span>
              <PocketInput type="password" autoComplete="new-password" value={key} disabled={busy}
                placeholder={cfg.voice.key.set ? "更换服务地址后请重新填写" : "按需填写"}
                onChange={e => { change({}); setKey(e.currentTarget.value); }} />
            </label>
          </>
        ) : null}
        {cfg.rev !== form.rev ? <small>设置已更新，请取消后重新编辑</small> : null}
        <div className="hp-line">
          <PocketButton disabled={busy || !draft} variant="ghost" onClick={clear}>取消</PocketButton>
          <PocketButton disabled={busy || !draft || cfg.rev !== form.rev} onClick={() => void save()}>保存语音设置</PocketButton>
        </div>
      </div>
    </PocketCard>
  );
}
