import { useEffect, useState } from "react";
import * as Tabs from "@radix-ui/react-tabs";
import * as Switch from "@radix-ui/react-switch";
import { ChevronRight } from "lucide-react";
import { voiceCatalogFor, type AcpHarnessInfoView, type AcpModelOptionView, type AssistantConfigView, type VoiceCatalogResponse } from "@herdr-pocket/protocol";
import { phoneEngineChoices, phoneVoiceChoice, type EnginePatch } from "../../../../mobile/src/lib/phoneAssistantEngine";
import {
  assistantStore, fetchAcpHarnesses, fetchAcpModels, fetchVoiceCatalog, loadAssistantConfig,
  loadAssistantSettings, resolveAssistantPlugins, saveAssistantConfig, updateAssistantSettings,
} from "../../lib/assistant";
import { liveStore } from "../../lib/store";
import { clientConfigStore, setConfig } from "../../lib/config";
import { PocketButton, PocketSelect, PocketSwitch, useToast } from "../PocketUI";
import type { AssistantTool } from "./PhoneAssistantSettingsWeb";

function useCatalog(cfg: AssistantConfigView | null) {
  const [harnesses, setHarnesses] = useState<AcpHarnessInfoView[]>([]);
  const [models, setModels] = useState<AcpModelOptionView[]>([]);
  const [catalog, setCatalog] = useState<VoiceCatalogResponse | null>(null);
  const [scanning, setScanning] = useState(false);
  const local = cfg?.executionMode === "acp";
  const device = cfg?.acp?.deviceId;
  const harness = cfg?.acp?.harness;
  const voice = cfg?.voice.provider;
  useEffect(() => {
    let active = true;
    setScanning(local);
    setHarnesses([]);
    if (local) {
      void fetchAcpHarnesses(device).then(result => {
        if (active) setHarnesses(result.harnesses);
      }).catch(() => {}).finally(() => { if (active) setScanning(false); });
    }
    return () => { active = false; };
  }, [local, device]);
  useEffect(() => {
    let active = true;
    setModels([]);
    if (local && harness) {
      void fetchAcpModels(harness, device).then(result => {
        if (active) setModels(result.models);
      }).catch(() => {});
    }
    return () => { active = false; };
  }, [local, harness, device]);
  useEffect(() => {
    let active = true;
    if (voice) {
      void fetchVoiceCatalog(voice).then(result => {
        if (active && result.provider === voice) setCatalog(result);
      }).catch(() => {});
    }
    return () => { active = false; };
  }, [voice]);

  const voices = voice ? (catalog?.provider === voice ? catalog : voiceCatalogFor(voice)).voices : [];
  return { harnesses, models, voices, scanning };
}

export function PhoneEngineWeb({ cfg, more }: { cfg: AssistantConfigView | null; more: (id: AssistantTool) => void }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const devices = liveStore.use(s => s.devices);
  const settings = assistantStore.use(s => s.settings);
  const ready = assistantStore.use(s => s.settingsHydrated);
  const plugins = clientConfigStore.use(s => s.config.plugins);
  const { harnesses, models, voices, scanning } = useCatalog(cfg);
  useEffect(() => { void loadAssistantSettings().catch(() => toast("暂时无法读取能力设置", true)); }, [toast]);

  if (!cfg) return <PocketButton variant="soft" onClick={() => void loadAssistantConfig()}>重新读取模型</PocketButton>;
  const hosts = Object.values(devices).filter(d => d.kind === "host");
  const [source, ...choices] = phoneEngineChoices(cfg, hosts, harnesses, models);
  if (!source) return null;
  const caps = resolveAssistantPlugins(settings.plugins);
  const voice = phoneVoiceChoice(cfg.voice, voices);
  if (voice) choices.push(voice);
  const run = async (task: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true);
    try {
      await task();
    } catch (error) {
      toast((error as Error).message || "未保存，请重试", true);
    } finally {
      setBusy(false);
    }
  };
  const save = (patch: EnginePatch) => void run(async () => {
    try {
      await saveAssistantConfig({ ...patch, rev: cfg.rev });
    } catch (e) {
      await loadAssistantConfig();
      throw e;
    }
  });
  const link = (id: AssistantTool, label: string) => (
    <PocketButton variant="ghost" size="sm" onClick={() => more(id)}>{label}<ChevronRight size={15} /></PocketButton>
  );
  return (
    <div className="hp-engine" data-testid="core-engine-controls">
      <Tabs.Root value={source.value} onValueChange={id => save(source.change(id))} activationMode="manual">
        <Tabs.List className="hp-source segmented" aria-label={source.label}>
          {source.options.map(o => (
            <Tabs.Trigger key={o.value} value={o.value} disabled={busy} className={o.value === source.value ? "active" : ""}>
              {o.label}
            </Tabs.Trigger>
          ))}
        </Tabs.List>
        <Tabs.Content className="hp-catalog" value={source.value} tabIndex={-1}>
          {choices.map(item => (
            <div key={item.key} className="hp-line hp-choice">
              <span>{item.label}</span>
              <PocketSelect
                ariaLabel={item.label} value={item.value} options={item.options} disabled={busy}
                onValueChange={value => save(item.change(value))}
              />
            </div>
          ))}
          {source.value === "acp" && (scanning || !harnesses.some(h => h.available)) ? (
            <small>{scanning ? "正在读取设备引擎…" : "暂无可用引擎，请检查电脑连接"}</small>
          ) : null}
        </Tabs.Content>
      </Tabs.Root>
      <div className="hp-capabilities">
        <div className="hp-line">
          <span>自动切换备用模型</span>
          <Switch.Root className="pk-switch" aria-label="自动切换备用模型" checked={cfg.autoFailover !== false} disabled={busy}
            onCheckedChange={autoFailover => save({ autoFailover })}>
            <Switch.Thumb className="pk-switch-thumb" />
          </Switch.Root>
        </div>
        <div className="hp-line">
          <span>动手前先问我</span>
          <PocketSwitch label="动手前先问我" checked={settings.confirm === "always"} disabled={busy || !ready}
            onCheckedChange={checked => void run(() => updateAssistantSettings({ confirm: checked ? "always" : "never" }))} />
        </div>
        <div className="hp-line">
          <span>桌面操控</span>
          <PocketSwitch label="桌面操控" checked={!!plugins?.computerUse} disabled={busy}
            onCheckedChange={checked => void run(() => setConfig("plugins.computerUse", checked))} />
        </div>
        <div className="hp-line">
          <span>AI 浏览器</span>
          <PocketSwitch label="AI 浏览器" checked={!!plugins?.aiBrowser || caps.browser === true} disabled={busy || !ready}
            onCheckedChange={checked => void run(async () => {
              await updateAssistantSettings({ plugins: { ...caps, browser: checked } });
              await setConfig("plugins.aiBrowser", checked);
            })} />
        </div>
      </div>
      <div className="hp-line hp-tools">
        {link("models", "管理模型")}{link("voice", "语音服务")}
        {link("plugins", "扩展能力")}{link("quotas", "额度")}
      </div>
    </div>
  );
}
