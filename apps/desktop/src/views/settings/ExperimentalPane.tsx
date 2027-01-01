import { useCallback, useEffect, useState } from "react";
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
} from "lucide-react";
import { assistantAvatarStore, setLiveAvatarDiyEnabled } from "../../lib/assistantAvatarStore";
import { loadAssistantSettings, updateAssistantSettings, useTeaHouseEnabled } from "../../lib/assistant";
import { isTauri } from "../../lib/bridge";
import { setConfig, useClientConfig } from "../../lib/config";
import { native, type HrpCliStatus } from "../../lib/native";
import { openSettingsFrame } from "../../shell/shellStore";
import {
  PocketBadge,
  PocketButton,
  PocketSwitch,
  useToast,
} from "../../components/PocketUI";
import { SwarmHexIcon } from "../../components/harnesses/SwarmHiveVisuals";
import { PaneTitle, SetHeading } from "./rows";

/**
 * Experimental features pane (`experimental.*` + experimental opt-in features).
 * Keeps the primary section focused strictly on the 2 real experimental capabilities:
 *   1. 动态形象工坊（实验性）
 *   2. 伙伴（实验性）
 * All 7 graduated built-in capabilities now live in formal Settings (`外观`, `电脑与中继`, `扩展市场`)
 * and remain accessible inside a default-collapsed compatibility disclosure pointing to the exact same keys.
 */
export function ExperimentalPane({ mobileLayout = false }: { mobileLayout?: boolean } = {}) {
  const toast = useToast();
  const cfg = useClientConfig();
  const inTauri = isTauri();

  const liveAvatarDiyEnabled = assistantAvatarStore.use((s) => s.liveAvatarDiyEnabled);
  const teaHouseOn = useTeaHouseEnabled();
  const [teaHouseBusy, setTeaHouseBusy] = useState(false);

  // Graduated capabilities (kept in collapsed compatibility disclosure sharing the exact same config keys)
  const aiBrowserOn = Boolean(cfg.plugins?.aiBrowser);
  const openCuOn = Boolean(cfg.plugins?.computerUse);
  const chatTurnRail = cfg.experimental?.chatTurnRail !== false;
  const spaceGroups = cfg.experimental?.spaceGroups !== false;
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
        const entry = mobileLayout ? "更多 → 伙伴" : "右侧侧栏与顶部伙伴栏目";
        toast(checked ? `已开启伙伴（实验性），可在${entry}使用` : "已关闭伙伴（实验性）");
      } catch (err) {
        toast((err as Error).message || "更新伙伴开关失败", true);
      } finally {
        setTeaHouseBusy(false);
      }
    },
    [mobileLayout, toast],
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
          toast("已开启 Atma 自动跨会话协作并同步各 AI 工具技能目录");
        } else {
          toast(checked ? "已开启 Atma 自动跨会话协作" : "已关闭 Atma 自动跨会话协作");
        }
      } catch (err) {
        toast((err as Error).message || "更新开关失败", true);
      }
    },
    [inTauri, refreshStatus, toast],
  );

  const handleSyncNow = useCallback(async () => {
    if (!inTauri) {
      toast("请在桌面客户端或终端执行 `atma skill install` 完成同步");
      return;
    }
    setSyncing(true);
    try {
      const next = await native.hrpSkillAction("install");
      if (next) setStatus(next);
      else await refreshStatus();
      toast("已同步 Atma 跨会话协作技能到所有已检测 AI 工具");
    } catch (err) {
      toast((err as Error).message || "同步失败", true);
    } finally {
      setSyncing(false);
    }
  }, [inTauri, refreshStatus, toast]);

  const targets = status?.skillTargets ?? [];

  return (
    <div className="pane" data-testid="experimental-settings-pane">
      <PaneTitle title="实验性功能" />

      <SetHeading>实验特性</SetHeading>

      <div data-testid="exp-primary-cards">
        {/* 1. Experimental 2.5D Dynamic Avatar DIY Studio (default OFF) */}
        <div className="sf-net-card" data-testid="exp-card-live-avatar-diy">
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
                开启后可在头像页创建并编辑纯白底 2.5D 动态形象。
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

        {/* 2. Experimental Multi-Device Partner Space (default OFF) */}
        <div className="sf-net-card" style={{ marginTop: 10 }} data-testid="exp-card-tea-house">
          <div className="sf-net-card-top">
            <div className="sf-net-card-main">
              <div className="sf-net-card-title">
                <Lock size={15} />
                <span>伙伴（实验性）</span>
                <PocketBadge tone={teaHouseOn ? "mint" : "neutral"}>
                  {teaHouseOn ? "已开启" : "已关闭"}
                </PocketBadge>
              </div>
              <div className="sf-net-card-meta">
                好友与私人助理的多端即时互通与协作空间。
              </div>
            </div>
            <PocketSwitch
              checked={teaHouseOn}
              disabled={teaHouseBusy}
              onCheckedChange={(v) => void handleToggleTeaHouse(v)}
              label="伙伴（实验性）"
              data-testid="exp-tea-house-switch"
            />
          </div>
        </div>
      </div>

      {/* Graduated capabilities tucked quietly out of sight by default (same real config keys) */}
      <details className="exp-graduated-fold" data-testid="exp-graduated-fold" style={{ marginTop: 18 }}>
        <summary className="exp-graduated-summary">
          <ChevronRight size={13} className="exp-graduated-chev" />
          <span>已转正的内置能力 · 已迁至正式设置（兼容开关）</span>
        </summary>
        <div className="exp-graduated-body">
          {/* 1. AI Browser */}
          <div className="sf-net-card" data-testid="exp-card-ai-browser">
            <div className="sf-net-card-top">
              <div className="sf-net-card-main">
                <div className="sf-net-card-title">
                  <Globe size={14} />
                  <span>AI 浏览器</span>
                  <PocketBadge tone={aiBrowserOn ? "mint" : "neutral"}>
                    {aiBrowserOn ? "已开启" : "已关闭"}
                  </PocketBadge>
                </div>
                <div className="sf-net-card-meta">
                  受控本地浏览器与页面协作，已迁至「扩展市场」。
                </div>
              </div>
              <div className="row" style={{ gap: 8, alignItems: "center", flexShrink: 0 }}>
                <PocketButton size="sm" variant="ghost" onClick={() => openSettingsFrame("plugins")}>
                  <span>扩展市场</span>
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
          <div className="sf-net-card" style={{ marginTop: 8 }} data-testid="exp-card-turn-rail">
            <div className="sf-net-card-top">
              <div className="sf-net-card-main">
                <div className="sf-net-card-title">
                  <FlaskConical size={14} />
                  <span>悬浮轮次刻度导航</span>
                  <PocketBadge tone={chatTurnRail ? "mint" : "neutral"}>
                    {chatTurnRail ? "已内置" : "已关闭"}
                  </PocketBadge>
                </div>
                <div className="sf-net-card-meta">
                  对话右侧显示轮次刻度，已迁至「外观」。
                </div>
              </div>
              <div className="row" style={{ gap: 8, alignItems: "center", flexShrink: 0 }}>
                <PocketButton size="sm" variant="ghost" onClick={() => openSettingsFrame("look")}>
                  <span>外观</span>
                  <ArrowRight size={12} />
                </PocketButton>
                <PocketSwitch
                  checked={chatTurnRail}
                  onCheckedChange={(v) => void handleToggleFlag("experimental.chatTurnRail", v, "悬浮轮次刻度导航")}
                  label="悬浮轮次刻度导航"
                  data-testid="exp-chat-turn-rail-switch"
                />
              </div>
            </div>
          </div>

          {/* 3. OpenCU */}
          <div className="sf-net-card" style={{ marginTop: 8 }} data-testid="exp-card-opencu">
            <div className="sf-net-card-top">
              <div className="sf-net-card-main">
                <div className="sf-net-card-title">
                  <Monitor size={14} />
                  <span>OpenCU 跨端桌面操控</span>
                  <PocketBadge tone={openCuOn ? "mint" : "neutral"}>
                    {openCuOn ? "已开启" : "已关闭"}
                  </PocketBadge>
                </div>
                <div className="sf-net-card-meta">
                  由开源 Daily-AC/opencu 驱动，已迁至「扩展市场」。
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

          {/* 4. Space Groups */}
          <div className="sf-net-card" style={{ marginTop: 8 }} data-testid="exp-card-space-groups">
            <div className="sf-net-card-top">
              <div className="sf-net-card-main">
                <div className="sf-net-card-title">
                  <FolderKanban size={14} />
                  <span>空间组合</span>
                  <PocketBadge tone={spaceGroups ? "mint" : "neutral"}>
                    {spaceGroups ? "已内置" : "已关闭"}
                  </PocketBadge>
                </div>
                <div className="sf-net-card-meta">
                  拖动或右键合并同项目空间，已迁至「外观」。
                </div>
              </div>
              <div className="row" style={{ gap: 8, alignItems: "center", flexShrink: 0 }}>
                <PocketButton size="sm" variant="ghost" onClick={() => openSettingsFrame("look")}>
                  <span>外观</span>
                  <ArrowRight size={12} />
                </PocketButton>
                <PocketSwitch
                  checked={spaceGroups}
                  onCheckedChange={(v) => void handleToggleFlag("experimental.spaceGroups", v, "空间组合")}
                  label="空间组合"
                  data-testid="exp-space-groups-switch"
                />
              </div>
            </div>
          </div>

          {/* 5. HRP Auto Collab */}
          <div className="sf-net-card" style={{ marginTop: 8 }}>
            <div className="sf-net-card-top">
              <div className="sf-net-card-main">
                <div className="sf-net-card-title">
                  <Waypoints size={14} />
                  <span>HRP 自动跨会话协作</span>
                  <PocketBadge tone={hrpAutoCollab ? "mint" : "neutral"}>
                    {hrpAutoCollab ? "已内置" : "已关闭"}
                  </PocketBadge>
                </div>
                <div className="sf-net-card-meta">
                  自动同步协作技能到本机 AI 工具，已迁至「电脑与中继」。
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

          {/* 6. Antigravity Swarm Hive */}
          <div className="sf-net-card" style={{ marginTop: 8 }}>
            <div className="sf-net-card-top">
              <div className="sf-net-card-main">
                <div className="sf-net-card-title">
                  <SwarmHexIcon size={14} />
                  <span>Antigravity 工蜂群</span>
                  <PocketBadge tone={swarmHiveView ? "mint" : "neutral"}>
                    {swarmHiveView ? "已内置" : "已关闭"}
                  </PocketBadge>
                </div>
                <div className="sf-net-card-meta">原生工蜂树与交互网状拓扑图，已迁至「电脑与中继」。</div>
              </div>
              <PocketSwitch
                checked={swarmHiveView}
                onCheckedChange={(v) => void handleToggleFlag("experimental.swarmHiveView", v, "Antigravity 工蜂群")}
                label="Antigravity 工蜂群"
                data-testid="exp-swarm-hive-switch"
              />
            </div>
          </div>

          {/* 7. DeepSeek Harness */}
          <div className="sf-net-card" style={{ marginTop: 8 }}>
            <div className="sf-net-card-top">
              <div className="sf-net-card-main">
                <div className="sf-net-card-title">
                  <Sparkles size={14} />
                  <span>DeepSeek Harness（dsh-tui）适配</span>
                  <PocketBadge tone={dshTuiAdapter ? "sky" : "neutral"}>
                    {dshTuiAdapter ? "已内置" : "已关闭"}
                  </PocketBadge>
                </div>
                <div className="sf-net-card-meta">识别 dsh / dsh-tui / dst 会话与编队，已迁至「电脑与中继」。</div>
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
