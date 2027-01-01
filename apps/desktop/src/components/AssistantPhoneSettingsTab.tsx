/**
 * Companion Phone OS "设置" App — native mobile inset-grouped architecture:
 * 1. Large Title header (zero overlap with status bar).
 * 2. Hero Assistant Profile Card (48px circular avatar, full 2-line layout, anti-squash).
 * 3. Core Assistant Settings (回复方式 / 服务商与模型 / 名字与语音 / unified 快速引导 + 导览).
 * 4. Connections & Appearance ("来源与外部渠道" / "手机外观装扮").
 * 5. Assistant Plugins (`enabled / total`) with live PocketSwitch toggles.
 * 6. Partner E2EE Privacy & Security toggle (`teaHouseEnabled`).
 */
import { memo, useEffect, useMemo, useState } from "react";
import {
  Blocks,
  Bot,
  ChevronRight,
  Compass,
  KeyRound,
  Mic,
  Palette,
  RadioTower,
  Search,
  ShieldCheck,
  Sparkles,
  UserRound,
  X,
} from "lucide-react";
import {
  OFFICIAL_ASSISTANT_PLUGIN_CATALOG,
  formatAcpHarnessLabel,
  resolveAssistantPluginReadiness,
  type AssistantPluginId,
  type OfficialAssistantPluginCatalogEntry,
} from "@herdr-pocket/protocol";
import {
  assistantActionError,
  assistantConfigStore,
  assistantStore,
  loadAssistantConfig,
  resolveAssistantPlugins,
  updateAssistantSettings,
  useTeaHouseEnabled,
} from "../lib/assistant";
import { assistantSourcesStore } from "../lib/assistantSourcesStore";
import { replayAssistantStageGuide } from "../lib/assistantStageGuide";
import { openPhone, openPhoneSettingsPage } from "../lib/phoneNavigation";
import { openSettingsFrame } from "../shell/shellStore";
import { settingsStore } from "../lib/store";
import { teaHouseStore } from "../lib/teaHouse";
import type { AssistantPhoneIdentityOption } from "../lib/assistantPhoneState";
import { PocketButton, PocketSwitch, useToast } from "./PocketUI";
import "../styles/phone-settings-os.css";

const COMPACT_PLUGIN_LIMIT = 6;

export interface AssistantPhoneSettingsTabProps {
  assistant: AssistantPhoneIdentityOption;
  avatarSrc?: string;
  skinName: string;
  onlineAccounts: number;
  totalAccounts: number;
}

export const AssistantPhoneSettingsTab = memo(function AssistantPhoneSettingsTab({
  assistant,
  avatarSrc,
  skinName,
  onlineAccounts,
  totalAccounts,
}: AssistantPhoneSettingsTabProps) {
  const toast = useToast();
  const isMain = assistant.id === "main";
  const server = settingsStore.use((s) => s.server);
  const assistantSettings = assistantStore.use((s) => s.settings);
  const cfg = assistantConfigStore.use((s) => s.config);
  const teaEnabled = useTeaHouseEnabled();
  const teaVaultLocked = teaHouseStore.use((s) => s.vaultLocked);
  const teaReady = teaHouseStore.use((s) => s.ready);
  const sourcesState = assistantSourcesStore.use((s) => s);

  const [pluginQuery, setPluginQuery] = useState("");
  const [showAllPlugins, setShowAllPlugins] = useState(false);
  const [savingPluginId, setSavingPluginId] = useState<string | null>(null);
  const [savingTea, setSavingTea] = useState(false);

  useEffect(() => {
    if (isMain && !cfg) void loadAssistantConfig();
  }, [isMain, cfg]);

  const activePlugins = useMemo(
    () => resolveAssistantPlugins(assistantSettings.plugins),
    [assistantSettings.plugins],
  );
  const enabledPluginCount = useMemo(
    () => OFFICIAL_ASSISTANT_PLUGIN_CATALOG.filter((p) => activePlugins[p.id] === true).length,
    [activePlugins],
  );

  const filteredPlugins = useMemo(() => {
    const q = pluginQuery.trim().toLowerCase();
    const list = q
      ? OFFICIAL_ASSISTANT_PLUGIN_CATALOG.filter((p) =>
          `${p.nameZh} ${p.summaryZh} ${p.id}`.toLowerCase().includes(q),
        )
      : OFFICIAL_ASSISTANT_PLUGIN_CATALOG;
    return showAllPlugins || q ? list : list.slice(0, COMPACT_PLUGIN_LIMIT);
  }, [pluginQuery, showAllPlugins]);

  const enabledSourceCount =
    1 +
    (sourcesState.pocketInternalEnabled ? 1 : 0) +
    sourcesState.sources.filter((s) => s.enabled).length;

  const replySummary = useMemo(() => {
    if (!cfg) return "切换电脑智能体、API 模型与自动整理";
    if (cfg.executionMode === "acp") {
      const harness = formatAcpHarnessLabel(cfg.acp?.harness || "claude");
      return cfg.acp?.model ? `电脑智能体 · ${harness} · ${cfg.acp.model}` : `电脑智能体 · ${harness}`;
    }
    return cfg.models?.[0] ? `API 模型 · ${cfg.models[0].model}` : "尚未选择回复模型";
  }, [cfg]);

  const modelsSummary = useMemo(() => {
    if (!cfg) return "接口服务商、密钥与主备队列";
    const providersCount = cfg.providers?.length ?? 0;
    const modelsCount = cfg.models?.length ?? 0;
    if (providersCount === 0 && modelsCount === 0) return "添加接口服务商与可用模型";
    return `${providersCount} 个服务商 · ${modelsCount} 个模型在用`;
  }, [cfg]);

  const voiceSummary = useMemo(() => {
    if (!cfg) return "头像昵称、实时语音与说话风格";
    const voiceState = cfg.voice?.provider ? "语音已开启" : "语音未开启";
    return `${cfg.name || "小羊"} · ${voiceState} · 说话风格`;
  }, [cfg]);

  const openPluginConfigInMarket = (entry: OfficialAssistantPluginCatalogEntry) => {
    openSettingsFrame("plugins", `plugin:${entry.id}`);
  };

  const handleTogglePlugin = async (entry: OfficialAssistantPluginCatalogEntry, next: boolean) => {
    if (!server) {
      toast("请先连接服务器", true);
      return;
    }
    const savedCfg = assistantSettings.pluginConfigs?.[entry.id];
    const targetReadiness = resolveAssistantPluginReadiness(entry, true, savedCfg, activePlugins);
    if (next && targetReadiness.state === "needs_config") {
      openPluginConfigInMarket(entry);
      toast(`请先在扩展市场补全「${entry.nameZh}」的必填参数`);
      return;
    }
    setSavingPluginId(entry.id);
    try {
      await updateAssistantSettings({ plugins: { ...activePlugins, [entry.id]: next } });
      toast(next ? "已开启插件" : "已停用插件");
    } catch (err) {
      toast(assistantActionError(err, "更新插件状态失败"), true);
    } finally {
      setSavingPluginId(null);
    }
  };

  const handleToggleTea = async (next: boolean) => {
    if (savingTea) return;
    setSavingTea(true);
    try {
      await updateAssistantSettings({ teaHouseEnabled: next });
      toast(next ? "已开启伙伴端到端社交" : "已关闭伙伴社交");
    } catch (err) {
      toast(assistantActionError(err, "更新伙伴设置失败"), true);
    } finally {
      setSavingTea(false);
    }
  };

  return (
    <section className="ap-page pso-page" data-testid="phone-settings-tab" aria-label="手机设置">
      <header className="pso-head">
        <h2 className="pso-title">设置</h2>
      </header>

      <div className="pso-scroll">
        {/* Group 1: Hero Assistant Profile Card */}
        {isMain ? (
          <button
            type="button"
            className="pso-card pso-profile-card pso-profile-btn"
            data-testid="phone-settings-profile-card"
            onClick={() => openPhoneSettingsPage("voice", "main")}
          >
            <span className="pso-avatar" aria-hidden="true">
              {avatarSrc ? <img src={avatarSrc} alt="" draggable={false} /> : <UserRound size={22} />}
            </span>
            <div className="pso-profile-meta">
              <div className="pso-profile-name-row">
                <strong className="pso-profile-name truncate">{assistant.name}</strong>
                <span className="pso-role-tag">主助理</span>
              </div>
              <small className="pso-profile-sub truncate">{replySummary}</small>
            </div>
            <ChevronRight size={16} className="pso-chevron" aria-hidden="true" />
          </button>
        ) : (
          <div className="pso-card pso-profile-card" data-testid="phone-settings-profile-card">
            <span className="pso-avatar" aria-hidden="true">
              {avatarSrc ? <img src={avatarSrc} alt="" draggable={false} /> : <UserRound size={22} />}
            </span>
            <div className="pso-profile-meta">
              <div className="pso-profile-name-row">
                <strong className="pso-profile-name truncate">{assistant.name}</strong>
              </div>
              <small className="pso-profile-sub truncate">{assistant.roleLabel}</small>
            </div>
          </div>
        )}

        {/* Group 2: Core Assistant Settings (consolidated inside Phone OS) */}
        {isMain ? (
          <div className="pso-group" data-testid="phone-settings-core-group">
            <div className="pso-group-label">助理设置</div>
            <div className="pso-card pso-list-card">
              <button
                type="button"
                className="pso-nav-row"
                data-testid="phone-settings-reply-row"
                onClick={() => openPhoneSettingsPage("reply", "main")}
              >
                <span className="pso-row-ic is-pink" aria-hidden="true">
                  <Bot size={15} />
                </span>
                <span className="pso-row-copy">
                  <strong>回复方式</strong>
                  <small className="truncate">{replySummary}</small>
                </span>
                <ChevronRight size={15} className="pso-chevron" aria-hidden="true" />
              </button>

              <button
                type="button"
                className="pso-nav-row"
                data-testid="phone-settings-models-row"
                onClick={() => openPhoneSettingsPage("models", "main")}
              >
                <span className="pso-row-ic is-sky" aria-hidden="true">
                  <KeyRound size={15} />
                </span>
                <span className="pso-row-copy">
                  <strong>服务商与模型</strong>
                  <small className="truncate">{modelsSummary}</small>
                </span>
                <ChevronRight size={15} className="pso-chevron" aria-hidden="true" />
              </button>

              <button
                type="button"
                className="pso-nav-row"
                data-testid="phone-settings-voice-row"
                onClick={() => openPhoneSettingsPage("voice", "main")}
              >
                <span className="pso-row-ic is-lav" aria-hidden="true">
                  <Mic size={15} />
                </span>
                <span className="pso-row-copy">
                  <strong>名字与语音</strong>
                  <small className="truncate">{voiceSummary}</small>
                </span>
                <ChevronRight size={15} className="pso-chevron" aria-hidden="true" />
              </button>

              {/* Single unified Guide row combining engine wizard + quick stage tour replay */}
              <div className="pso-split-row">
                <button
                  type="button"
                  className="pso-split-main"
                  data-testid="phone-settings-guide-row"
                  onClick={() => openPhoneSettingsPage("guide", "main")}
                >
                  <span className="pso-row-ic is-mint" aria-hidden="true">
                    <Compass size={15} />
                  </span>
                  <span className="pso-row-copy">
                    <strong>快速引导</strong>
                    <small className="truncate">选好回复引擎与日常习惯</small>
                  </span>
                </button>
                <button
                  type="button"
                  className="pso-split-pill"
                  data-testid="phone-settings-replay-guide-row"
                  aria-label="重新查看助理引导"
                  title="重播 3 步交互导览"
                  onClick={() => replayAssistantStageGuide()}
                >
                  <Sparkles size={11.5} aria-hidden="true" />
                  <span>导览</span>
                </button>
              </div>
            </div>
          </div>
        ) : null}

        {/* Group 3: Connections & Appearance */}
        <div className="pso-group">
          <div className="pso-group-label">连接与外观</div>
          <div className="pso-card pso-list-card">
            <button
              type="button"
              className="pso-nav-row"
              data-testid="phone-settings-sources-row"
              onClick={() => openPhone("sources")}
            >
              <span className="pso-row-ic is-sky" aria-hidden="true">
                <RadioTower size={15} />
              </span>
              <span className="pso-row-copy">
                <strong>来源与外部渠道</strong>
                <small className="truncate">
                  {totalAccounts > 0
                    ? `${onlineAccounts}/${totalAccounts} 渠道在线 · ${enabledSourceCount} 项订阅`
                    : `接入微信/飞书/QQ 与 ${enabledSourceCount} 项订阅`}
                </small>
              </span>
              <ChevronRight size={15} className="pso-chevron" aria-hidden="true" />
            </button>

            <button
              type="button"
              className="pso-nav-row"
              data-testid="phone-settings-dress-row"
              onClick={() => openPhone("dress")}
            >
              <span className="pso-row-ic is-pink" aria-hidden="true">
                <Palette size={15} />
              </span>
              <span className="pso-row-copy">
                <strong>手机外观装扮</strong>
                <small className="truncate">当前材质：{skinName}</small>
              </span>
              <ChevronRight size={15} className="pso-chevron" aria-hidden="true" />
            </button>
          </div>
        </div>

        {/* Group 4: Assistant Plugins */}
        {isMain ? (
          <div className="pso-group" data-testid="phone-settings-plugins-card">
            <div className="pso-group-head">
              <span className="pso-group-label">
                <Blocks size={12} aria-hidden="true" />
                <span>助理插件</span>
              </span>
              <span className="pso-count-pill mono">
                {enabledPluginCount}/{OFFICIAL_ASSISTANT_PLUGIN_CATALOG.length}
              </span>
            </div>

            <div className="pso-card pso-plugins-card">
              <label className="pso-search">
                <Search size={13} aria-hidden="true" />
                <input
                  type="search"
                  className="pso-search-input"
                  value={pluginQuery}
                  onChange={(e) => setPluginQuery(e.target.value)}
                  placeholder="筛选助理插件…"
                  aria-label="筛选助理插件"
                  data-testid="phone-settings-plugin-search"
                />
                {pluginQuery ? (
                  <button
                    type="button"
                    className="pso-search-clear"
                    aria-label="清空插件搜索"
                    onClick={() => setPluginQuery("")}
                  >
                    <X size={12} />
                  </button>
                ) : null}
              </label>

              <div className="pso-plugin-list">
                {filteredPlugins.map((entry) => {
                  const isOn = activePlugins[entry.id] === true;
                  const savedCfg = assistantSettings.pluginConfigs?.[entry.id];
                  const readiness = resolveAssistantPluginReadiness(entry, isOn, savedCfg, activePlugins);
                  const projected = resolveAssistantPluginReadiness(entry, true, savedCfg, activePlugins);
                  const badge = isOn
                    ? readiness
                    : projected.state === "needs_config" || projected.state === "needs_dep"
                      ? projected
                      : null;
                  return (
                    <div
                      key={entry.id}
                      className="pso-plugin-row"
                      data-testid={`phone-settings-plugin-${entry.id}`}
                    >
                      <button
                        type="button"
                        className="pso-plugin-main"
                        data-testid={`phone-settings-plugin-open-${entry.id}`}
                        aria-label={`打开${entry.nameZh}参数设置`}
                        onClick={() => openPluginConfigInMarket(entry)}
                      >
                        <span className="pso-plugin-title-line">
                          <strong className="truncate">{entry.nameZh}</strong>
                          {badge ? (
                            <span
                              className={`pso-plugin-tag is-${badge.tone}`}
                              data-testid={`phone-settings-plugin-status-${entry.id}`}
                            >
                              {badge.label}
                            </span>
                          ) : null}
                        </span>
                        <small className="truncate">{entry.summaryZh}</small>
                      </button>
                      <PocketSwitch
                        checked={isOn}
                        disabled={savingPluginId !== null}
                        onCheckedChange={(next) => void handleTogglePlugin(entry, next)}
                        label={entry.nameZh}
                      />
                    </div>
                  );
                })}
                {filteredPlugins.length === 0 ? (
                  <div className="pso-empty-note">未找到匹配的插件</div>
                ) : null}
              </div>

              {!pluginQuery && OFFICIAL_ASSISTANT_PLUGIN_CATALOG.length > COMPACT_PLUGIN_LIMIT ? (
                <div className="pso-expand-row">
                  <PocketButton
                    size="sm"
                    variant="ghost"
                    data-testid="phone-settings-plugins-expand"
                    onClick={() => setShowAllPlugins((v) => !v)}
                  >
                    {showAllPlugins
                      ? "收起部分插件"
                      : `展开全部 ${OFFICIAL_ASSISTANT_PLUGIN_CATALOG.length} 项插件`}
                  </PocketButton>
                </div>
              ) : null}
            </div>
          </div>
        ) : null}

        {/* Group 5: Privacy & Partner E2EE */}
        {isMain ? (
          <div className="pso-group" data-testid="phone-settings-social-card">
            <div className="pso-group-label">安全与伙伴社交</div>
            <div className="pso-card pso-list-card">
              <div className="pso-switch-row">
                <span className="pso-row-ic is-lav" aria-hidden="true">
                  <ShieldCheck size={15} />
                </span>
                <div className="pso-row-copy">
                  <strong>伙伴端到端加密</strong>
                  <small className="truncate">
                    {!teaEnabled
                      ? "未开启"
                      : teaVaultLocked
                        ? "已开启 · 密钥库待解锁"
                        : teaReady
                          ? "已就绪 · 端到端加密保护中"
                          : "正在初始化加密通道"}
                  </small>
                </div>
                <PocketSwitch
                  checked={teaEnabled}
                  disabled={savingTea}
                  onCheckedChange={(next) => void handleToggleTea(next)}
                  label="伙伴端到端加密"
                />
              </div>
            </div>
          </div>
        ) : null}
      </div>
    </section>
  );
});
