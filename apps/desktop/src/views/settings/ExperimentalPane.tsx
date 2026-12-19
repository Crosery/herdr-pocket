import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import {
  ArrowRight,
  Check,
  ChevronRight,
  FlaskConical,
  FolderKanban,
  Globe,
  Lock,
  Monitor,
  RefreshCw,
  Sparkles,
  Wand2,
  Waypoints,
  Zap,
} from "lucide-react";
import type { DecisionBackendConfig, DecisionBackendProvider } from "@herdr-pocket/protocol";
import { assistantAvatarStore, setLiveAvatarDiyEnabled } from "../../lib/assistantAvatarStore";
import { assistantStore, loadAssistantSettings, updateAssistantSettings, useTeaHouseEnabled } from "../../lib/assistant";
import { isTauri } from "../../lib/bridge";
import { setConfig, useClientConfig } from "../../lib/config";
import { native, type HrpCliStatus } from "../../lib/native";
import { openSettingsFrame } from "../../shell/shellStore";
import {
  PocketBadge,
  PocketButton,
  PocketInput,
  PocketSelect,
  PocketSwitch,
  useToast,
} from "../../components/PocketUI";
import { SwarmHexIcon } from "../../components/harnesses/SwarmHiveVisuals";
import { PaneTitle, SetHeading } from "./rows";

/**
 * Experimental features pane (`experimental.*` + experimental plugins).
 * Keeps the primary list focused exclusively on real experimental capabilities:
 *   1. AI 浏览器 (AI Browser)
 *   2. 悬浮轮次刻度导航 (Turn Rail)
 *   3. OpenCU 跨端桌面操控 (Computer Use)
 *   4. 空间组合 (Space Groups — default OFF)
 * Graduated built-in capabilities stay tucked inside a collapsed disclosure at the bottom.
 */
export function ExperimentalPane() {
  const toast = useToast();
  const cfg = useClientConfig();
  const inTauri = isTauri();

  const aiBrowserOn = Boolean(cfg.plugins?.aiBrowser);
  const openCuOn = Boolean(cfg.plugins?.computerUse);
  const chatTurnRail = cfg.experimental?.chatTurnRail !== false;
  const spaceGroups = cfg.experimental?.spaceGroups !== false;
  const liveAvatarDiyEnabled = assistantAvatarStore.use((s) => s.liveAvatarDiyEnabled);
  const teaHouseOn = useTeaHouseEnabled();
  const [teaHouseBusy, setTeaHouseBusy] = useState(false);
  const assistantState = useSyncExternalStore(assistantStore.subscribe, assistantStore.get, assistantStore.get);
  const actionChainOn = Boolean(assistantState.settings.actionChainEnabled);
  const savedBackend = assistantState.settings.actionChainBackend ?? null;
  const [acProvider, setAcProvider] = useState<DecisionBackendProvider>(savedBackend?.provider ?? "systemone");
  const [acBaseUrl, setAcBaseUrl] = useState(savedBackend?.baseUrl ?? "");
  const [acModel, setAcModel] = useState(savedBackend?.model ?? "");
  const [acKeyEnv, setAcKeyEnv] = useState(savedBackend?.apiKeyEnv ?? "");
  const [acSaving, setAcSaving] = useState(false);

  useEffect(() => {
    setAcProvider(savedBackend?.provider ?? "systemone");
    setAcBaseUrl(savedBackend?.baseUrl ?? "");
    setAcModel(savedBackend?.model ?? "");
    setAcKeyEnv(savedBackend?.apiKeyEnv ?? "");
  }, [savedBackend?.provider, savedBackend?.baseUrl, savedBackend?.model, savedBackend?.apiKeyEnv]);

  // Graduated built-in capabilities (kept in collapsed disclosure for advanced overrides)
  const hrpAutoCollab = cfg.experimental?.hrpAutoCollab !== false;
  const swarmHiveView = cfg.experimental?.swarmHiveView !== false;
  const dshTuiAdapter = cfg.experimental?.dshTuiAdapter !== false;

  const [status, setStatus] = useState<HrpCliStatus | null>(null);
  const [syncing, setSyncing] = useState(false);

  const refreshStatus = useCallback(async () => {
    if (!inTauri) return;
    try {
      const next = await native.hrpCliStatus();
      setStatus(next);
    } catch {
      // keep previous status
    }
  }, [inTauri]);

  useEffect(() => {
    void refreshStatus();
    void loadAssistantSettings().catch(() => {});
  }, [refreshStatus]);

  const handleToggleTeaHouse = useCallback(
    async (checked: boolean) => {
      setTeaHouseBusy(true);
      try {
        await updateAssistantSettings({ teaHouseEnabled: checked });
        toast(checked ? "已开启茶会（实验性），可在右侧侧栏卡片与顶部茶会栏目使用" : "已关闭茶会（实验性）");
      } catch (err) {
        toast((err as Error).message || "更新茶会开关失败", true);
      } finally {
        setTeaHouseBusy(false);
      }
    },
    [toast],
  );

  const handleToggleFlag = useCallback(
    async (
      key:
        | "plugins.aiBrowser"
        | "plugins.computerUse"
        | "experimental.chatTurnRail"
        | "experimental.spaceGroups"
        | "experimental.swarmHiveView"
        | "experimental.dshTuiAdapter",
      checked: boolean,
      label: string,
    ) => {
      try {
        await setConfig(key, checked);
        toast(checked ? `已开启${label}` : `已关闭${label}`);
      } catch (err) {
        toast((err as Error).message || "更新开关失败", true);
      }
    },
    [toast],
  );

  const handleToggleHrpAutoCollab = useCallback(
    async (checked: boolean) => {
      try {
        await setConfig("experimental.hrpAutoCollab", checked);
        if (checked && inTauri) {
          setSyncing(true);
          try {
            const next = await native.hrpSkillAction("install");
            if (next) setStatus(next);
            else await refreshStatus();
          } finally {
            setSyncing(false);
          }
          toast("已开启 HRP 自动跨会话协作并同步各 AI 工具技能目录");
        } else {
          toast(checked ? "已开启 HRP 自动跨会话协作" : "已关闭 HRP 自动跨会话协作");
        }
      } catch (err) {
        toast((err as Error).message || "更新开关失败", true);
      }
    },
    [inTauri, refreshStatus, toast],
  );

  const handleSyncNow = useCallback(async () => {
    if (!inTauri) {
      toast("请在桌面客户端或终端执行 `hrp skill install` 完成同步");
      return;
    }
    setSyncing(true);
    try {
      const next = await native.hrpSkillAction("install");
      if (next) setStatus(next);
      else await refreshStatus();
      toast("已同步 HRP 跨会话协作技能到所有已检测 AI 工具");
    } catch (err) {
      toast((err as Error).message || "同步失败", true);
    } finally {
      setSyncing(false);
    }
  }, [inTauri, refreshStatus, toast]);

  const handleToggleActionChain = useCallback(
    async (checked: boolean) => {
      try {
        await updateAssistantSettings({ actionChainEnabled: checked });
        toast(checked ? "已开启行动链快决策插件（实验性）" : "已关闭行动链快决策插件（实验性）");
      } catch (err) {
        toast((err as Error).message || "更新实验开关失败", true);
      }
    },
    [toast],
  );

  const handleSaveActionChainBackend = useCallback(async () => {
    setAcSaving(true);
    try {
      const nextBackend: DecisionBackendConfig = {
        provider: acProvider,
        ...(acBaseUrl.trim() ? { baseUrl: acBaseUrl.trim() } : {}),
        ...(acModel.trim() ? { model: acModel.trim() } : {}),
        ...(acKeyEnv.trim() ? { apiKeyEnv: acKeyEnv.trim() } : {}),
        bypassProxy: true,
      };
      await updateAssistantSettings({ actionChainBackend: nextBackend });
      toast("已保存行动链决策引擎参数");
    } catch (err) {
      toast((err as Error).message || "保存决策引擎参数失败", true);
    } finally {
      setAcSaving(false);
    }
  }, [acBaseUrl, acKeyEnv, acModel, acProvider, toast]);

  const targets = status?.skillTargets ?? [];

  return (
    <div className="pane" data-testid="experimental-settings-pane">
      <PaneTitle
        title="实验性功能"
        about="正在快速迭代的前沿能力；成熟能力已默认内置，此处仅保留仍在实验阶段的特性"
      />

      <SetHeading>实验特性</SetHeading>

      {/* 1. AI Browser */}
      <div className="sf-net-card" data-testid="exp-card-ai-browser">
        <div className="sf-net-card-top">
          <div className="sf-net-card-main">
            <div className="sf-net-card-title">
              <Globe size={15} />
              <span>AI 浏览器</span>
              <PocketBadge tone={aiBrowserOn ? "mint" : "neutral"}>
                {aiBrowserOn ? "已开启" : "已关闭"}
              </PocketBadge>
            </div>
            <div className="sf-net-card-meta">
              启用受控本地浏览器空间、虚拟光标与 AI 页面协作能力；启用后各 AI 会通过静态精简技能自动知晓何时调用，不干扰已有对话缓存。
            </div>
          </div>
          <div className="row" style={{ gap: 8, alignItems: "center", flexShrink: 0 }}>
            <PocketButton size="sm" variant="ghost" onClick={() => openSettingsFrame("plugins")}>
              <span>引擎与详情</span>
              <ArrowRight size={12} />
            </PocketButton>
            <PocketSwitch
              checked={aiBrowserOn}
              onCheckedChange={(v) => void handleToggleFlag("plugins.aiBrowser", v, "AI 浏览器")}
              label="AI 浏览器"
              data-testid="exp-ai-browser-switch"
            />
          </div>
        </div>
      </div>

      {/* 2. Turn navigation */}
      <div className="sf-net-card" style={{ marginTop: 10 }} data-testid="exp-card-turn-rail">
        <div className="sf-net-card-top">
          <div className="sf-net-card-main">
            <div className="sf-net-card-title">
              <FlaskConical size={15} />
              <span>悬浮轮次刻度导航</span>
              <PocketBadge tone={chatTurnRail ? "mint" : "neutral"}>
                {chatTurnRail ? "已开启" : "已关闭"}
              </PocketBadge>
            </div>
            <div className="sf-net-card-meta">
              在对话右侧独立槽位呈现交互刻度线，悬停预览单轮问答，点击任意刻度快速定位对应轮次且不遮挡文字。
            </div>
          </div>
          <PocketSwitch
            checked={chatTurnRail}
            onCheckedChange={(v) => void handleToggleFlag("experimental.chatTurnRail", v, "悬浮轮次刻度导航")}
            label="悬浮轮次刻度导航"
            data-testid="exp-chat-turn-rail-switch"
          />
        </div>
      </div>

      {/* 3. OpenCU */}
      <div className="sf-net-card" style={{ marginTop: 10 }} data-testid="exp-card-opencu">
        <div className="sf-net-card-top">
          <div className="sf-net-card-main">
            <div className="sf-net-card-title">
              <Monitor size={15} />
              <span>OpenCU 跨端桌面操控</span>
              <PocketBadge tone={openCuOn ? "mint" : "neutral"}>
                {openCuOn ? "已开启" : "已关闭"}
              </PocketBadge>
            </div>
            <div className="sf-net-card-meta">
              由开源 Daily-AC/opencu 驱动的跨平台桌面与 Android 操控能力，支持画中画监控与人工随时接管。
            </div>
          </div>
          <div className="row" style={{ gap: 8, alignItems: "center", flexShrink: 0 }}>
            <PocketButton size="sm" variant="ghost" onClick={() => openSettingsFrame("plugins")}>
              <span>权限与安装</span>
              <ArrowRight size={12} />
            </PocketButton>
            <PocketSwitch
              checked={openCuOn}
              onCheckedChange={(v) => void handleToggleFlag("plugins.computerUse", v, "OpenCU 跨端桌面操控")}
              label="OpenCU 跨端桌面操控"
              data-testid="exp-opencu-switch"
            />
          </div>
        </div>
      </div>

      {/* 4. Space Groups (default OFF) */}
      <div className="sf-net-card" style={{ marginTop: 10 }} data-testid="exp-card-space-groups">
        <div className="sf-net-card-top">
          <div className="sf-net-card-main">
            <div className="sf-net-card-title">
              <FolderKanban size={15} />
              <span>空间组合</span>
              <PocketBadge tone={spaceGroups ? "mint" : "neutral"}>
                {spaceGroups ? "已开启" : "已关闭"}
              </PocketBadge>
            </div>
            <div className="sf-net-card-meta">
              将同一项目的多个空间拖到一起或右键合并为「组合空间」，默认由成员空间自动命名，支持自定义改名、按主题呈现堆叠徽章及一键解散。
            </div>
          </div>
          <PocketSwitch
            checked={spaceGroups}
            onCheckedChange={(v) => void handleToggleFlag("experimental.spaceGroups", v, "空间组合")}
            label="空间组合"
            data-testid="exp-space-groups-switch"
          />
        </div>
      </div>

      {/* 5. Experimental 2.5D Dynamic Avatar DIY Studio (default OFF) */}
      <div className="sf-net-card" style={{ marginTop: 10 }} data-testid="exp-card-live-avatar-diy">
        <div className="sf-net-card-top">
          <div className="sf-net-card-main">
            <div className="sf-net-card-title">
              <Wand2 size={15} />
              <span>动态形象工坊（实验性）</span>
              <PocketBadge tone={liveAvatarDiyEnabled ? "mint" : "neutral"}>
                {liveAvatarDiyEnabled ? "已开启" : "已关闭"}
              </PocketBadge>
            </div>
            <div className="sf-net-card-meta">
              开启后可在助理头像页创建并编辑纯白底 2.5D 实时动态形象，不影响已有头像。
            </div>
          </div>
          <PocketSwitch
            checked={liveAvatarDiyEnabled}
            onCheckedChange={(v) => {
              setLiveAvatarDiyEnabled(v);
              toast(v ? "已开启「动态形象工坊（实验性）」" : "已关闭「动态形象工坊（实验性）」");
            }}
            label="动态形象工坊（实验性）"
            data-testid="exp-live-avatar-diy-switch"
          />
        </div>
      </div>

      {/* 6. Tea House Experimental Multi-Device E2EE Social Network (default OFF) */}
      <div className="sf-net-card" style={{ marginTop: 10 }} data-testid="exp-card-tea-house">
        <div className="sf-net-card-top">
          <div className="sf-net-card-main">
            <div className="sf-net-card-title">
              <Lock size={15} />
              <span>茶会（实验性）</span>
              <PocketBadge tone={teaHouseOn ? "mint" : "neutral"}>
                {teaHouseOn ? "已开启" : "已关闭"}
              </PocketBadge>
            </div>
            <div className="sf-net-card-meta">
              多端同步的端到端加密茶友私聊与茶桌群聊（X25519 + Ed25519 + AES-256-GCM），默认关闭零占用；开启后在助理右侧侧栏卡片与顶部出现「茶会」入口，并支持个人资料与 15 分钟单次加密邀请链接。
            </div>
          </div>
          <PocketSwitch
            checked={teaHouseOn}
            disabled={teaHouseBusy}
            onCheckedChange={(v) => void handleToggleTeaHouse(v)}
            label="茶会（实验性）"
            data-testid="exp-tea-house-switch"
          />
        </div>
      </div>

      {/* 7. Action-Chain Fast Decision Plugin (Experimental, default OFF) */}
      <div className="sf-net-card" style={{ marginTop: 10 }} data-testid="exp-card-action-chain">
        <div className="sf-net-card-top">
          <div className="sf-net-card-main">
            <div className="sf-net-card-title">
              <Zap size={15} />
              <span>行动链快决策插件（实验性）</span>
              <PocketBadge tone={actionChainOn ? "mint" : "neutral"}>
                {actionChainOn ? "已开启" : "已关闭"}
              </PocketBadge>
            </div>
            <div className="sf-net-card-meta">
              以桌面操控为核心的超低延迟快决策执行插件：支持两参数目标与动态动作词表、4 级桌面定位（AX 剪枝 + 轮廓自动标号）、双相帧差早退、高风险拦截与人工移动鼠标即刻让权。关闭时零界面占用。
            </div>
          </div>
          <PocketSwitch
            checked={actionChainOn}
            onCheckedChange={(v) => void handleToggleActionChain(v)}
            label="行动链快决策插件（实验性）"
            data-testid="exp-action-chain-switch"
          />
        </div>
        {actionChainOn ? (
          <div
            data-testid="exp-action-chain-backend-panel"
            style={{
              marginTop: 12,
              paddingTop: 12,
              borderTop: "1px solid var(--divider)",
              display: "grid",
              gap: 8,
            }}
          >
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
              <PocketSelect
                size="sm"
                ariaLabel="决策协议类型"
                value={acProvider}
                onValueChange={(v) => setAcProvider(v as DecisionBackendProvider)}
                options={[
                  { value: "systemone", label: "SystemOne 原生决策协议" },
                  { value: "openai_json", label: "OpenAI 兼容 JSON 决策协议" },
                  { value: "gemini_decisions", label: "Gemini Decisions 协议" },
                  { value: "mock", label: "离线模拟引擎（测试用）" },
                ]}
              />
              <PocketInput
                value={acModel}
                onChange={(e) => setAcModel(e.target.value)}
                placeholder="决策模型名称（可选）"
                aria-label="决策模型名称"
              />
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 180px auto", gap: 8, alignItems: "center" }}>
              <PocketInput
                value={acBaseUrl}
                onChange={(e) => setAcBaseUrl(e.target.value)}
                placeholder="决策服务地址（https://...）"
                aria-label="决策服务地址"
              />
              <PocketInput
                value={acKeyEnv}
                onChange={(e) => setAcKeyEnv(e.target.value)}
                placeholder="凭据环境变量名"
                aria-label="凭据环境变量名"
              />
              <PocketButton
                size="sm"
                variant="soft"
                disabled={acSaving}
                data-testid="exp-action-chain-save-btn"
                onClick={() => void handleSaveActionChainBackend()}
              >
                <span>{acSaving ? "保存中…" : "保存参数"}</span>
              </PocketButton>
            </div>
          </div>
        ) : null}
      </div>

      {/* Graduated built-in capabilities tucked quietly out of sight by default */}
      <details className="exp-graduated-fold" style={{ marginTop: 18 }}>
        <summary className="exp-graduated-summary">
          <ChevronRight size={13} className="exp-graduated-chev" />
          <span>已转正的内置能力（默认已启用 · 3 项）</span>
        </summary>
        <div className="exp-graduated-body">
          <div className="sf-net-card">
            <div className="sf-net-card-top">
              <div className="sf-net-card-main">
                <div className="sf-net-card-title">
                  <Waypoints size={14} />
                  <span>HRP 自动跨会话协作</span>
                  <PocketBadge tone={hrpAutoCollab ? "mint" : "neutral"}>{hrpAutoCollab ? "已内置" : "已关闭"}</PocketBadge>
                </div>
                <div className="sf-net-card-meta">
                  自动同步精简技能到各 AI CLI，不注入对话上下文噪音。
                  {targets.length > 0 ? ` 已检测 ${targets.filter((t) => t.installed).length}/${targets.length} 个工具。` : ""}
                </div>
              </div>
              <div className="row" style={{ gap: 8, alignItems: "center", flexShrink: 0 }}>
                <PocketButton size="sm" variant="soft" disabled={syncing} data-testid="exp-hrp-sync-btn" onClick={() => void handleSyncNow()}>
                  {syncing ? <RefreshCw size={12} className="pk-spin" /> : <Check size={12} />}
                  <span>{syncing ? "同步中…" : "同步"}</span>
                </PocketButton>
                <PocketSwitch
                  checked={hrpAutoCollab}
                  onCheckedChange={(v) => void handleToggleHrpAutoCollab(v)}
                  label="HRP 自动跨会话协作"
                  data-testid="exp-hrp-auto-collab-switch"
                />
              </div>
            </div>
          </div>

          <div className="sf-net-card" style={{ marginTop: 8 }}>
            <div className="sf-net-card-top">
              <div className="sf-net-card-main">
                <div className="sf-net-card-title">
                  <SwarmHexIcon size={14} />
                  <span>Antigravity 工蜂群</span>
                  <PocketBadge tone={swarmHiveView ? "mint" : "neutral"}>{swarmHiveView ? "已内置" : "已关闭"}</PocketBadge>
                </div>
                <div className="sf-net-card-meta">原生工蜂树与交互网状拓扑图。</div>
              </div>
              <PocketSwitch
                checked={swarmHiveView}
                onCheckedChange={(v) => void handleToggleFlag("experimental.swarmHiveView", v, "Antigravity 工蜂群")}
                label="Antigravity 工蜂群"
                data-testid="exp-swarm-hive-switch"
              />
            </div>
          </div>

          <div className="sf-net-card" style={{ marginTop: 8 }}>
            <div className="sf-net-card-top">
              <div className="sf-net-card-main">
                <div className="sf-net-card-title">
                  <Sparkles size={14} />
                  <span>DeepSeek Harness（dsh-tui）适配</span>
                  <PocketBadge tone={dshTuiAdapter ? "sky" : "neutral"}>{dshTuiAdapter ? "已内置" : "已关闭"}</PocketBadge>
                </div>
                <div className="sf-net-card-meta">识别 dsh / dsh-tui / dst 会话与编队。</div>
              </div>
              <PocketSwitch
                checked={dshTuiAdapter}
                onCheckedChange={(v) => void handleToggleFlag("experimental.dshTuiAdapter", v, "DeepSeek Harness 适配")}
                label="DeepSeek Harness 适配"
                data-testid="exp-dsh-tui-switch"
              />
            </div>
          </div>
        </div>
      </details>
    </div>
  );
}
