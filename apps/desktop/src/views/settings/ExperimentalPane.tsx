import { useCallback, useEffect, useState } from "react";
import { Check, FlaskConical, RefreshCw, Sparkles, Waypoints } from "lucide-react";
import { isTauri } from "../../lib/bridge";
import { setConfig, useClientConfig } from "../../lib/config";
import { native, type HrpCliStatus } from "../../lib/native";
import { PocketBadge, PocketButton, PocketSwitch, useToast } from "../../components/PocketUI";
import { SwarmHexIcon } from "../../components/harnesses/SwarmHiveVisuals";
import { PaneTitle, SetHeading, SetRow } from "./rows";

/**
 * Experimental features pane (`experimental.*`).
 * Hosts the default-on HRP Cross-Session Auto-Collaboration switch & live multi-harness
 * skill sync matrix, plus modular special-mode harness highlights (AGY Swarm Hive & DSH-TUI).
 */
export function ExperimentalPane() {
  const toast = useToast();
  const cfg = useClientConfig();
  const inTauri = isTauri();
  const hrpAutoCollab = cfg.experimental?.hrpAutoCollab !== false;
  const swarmHiveView = cfg.experimental?.swarmHiveView !== false;
  const dshTuiAdapter = cfg.experimental?.dshTuiAdapter !== false;
  const chatTurnRail = cfg.experimental?.chatTurnRail !== false;

  const handleToggleExperimentalFlag = useCallback(
    async (
      key: "experimental.swarmHiveView" | "experimental.dshTuiAdapter" | "experimental.chatTurnRail",
      checked: boolean,
      label: string,
    ) => {
      try {
        await setConfig(key, checked);
        toast(checked ? `已开启${label}` : `已关闭${label}`);
      } catch (err) {
        toast((err as Error).message || "更新实验性开关失败", true);
      }
    },
    [toast],
  );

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
  }, [refreshStatus]);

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
        toast((err as Error).message || "更新实验性开关失败", true);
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

  const targets = status?.skillTargets ?? [];

  return (
    <div className="pane" data-testid="experimental-settings-pane">
      <PaneTitle
        title="实验性功能"
        about="默认启用的前沿多 Agent 协同能力与模块化 Harness 专属适配，可随时一键开关"
      />

      <SetHeading>跨会话协作</SetHeading>
      <SetRow
        title="HRP 自动跨会话协作"
        about="默认开启。各 AI 在实例内部继续使用原生子 Agent / 蜂群；跨窗口、跨空间、跨设备沟通与排布时，通过精简 HRP Skill 自动发现并协同，不向聊天正文注入提示词噪音。"
      >
        <PocketSwitch
          checked={hrpAutoCollab}
          onCheckedChange={(v) => void handleToggleHrpAutoCollab(v)}
          label="HRP 自动跨会话协作"
          data-testid="exp-hrp-auto-collab-switch"
        />
      </SetRow>

      <div className="sf-net-card" style={{ marginTop: 10 }}>
        <div className="sf-net-card-top">
          <div className="sf-net-card-main">
            <div className="sf-net-card-title">
              <Waypoints size={15} />
              <span>AI 跨边界协作发现状态</span>
              <PocketBadge tone={hrpAutoCollab ? "mint" : "neutral"}>
                {hrpAutoCollab ? "默认已启用" : "已关闭"}
              </PocketBadge>
            </div>
            <div className="sf-net-card-meta">
              支持自动同步精简指引至 Claude Code、Codex、Antigravity / Gemini、DeepSeek Harness（dsh-tui）与 OMP 技能目录，让所有 AI 自动知晓 <code className="exp-inline-code">hrp where</code>、<code className="exp-inline-code">hrp agents read</code> 与 <code className="exp-inline-code">hrp agents tell</code>。
            </div>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 8 }}>
              {targets.length > 0 ? (
                targets.map((t) => (
                  <PocketBadge
                    key={t.harness}
                    tone={t.installed ? (t.upToDate ? "mint" : "warn") : "neutral"}
                  >
                    {t.harness} · {t.installed ? (t.upToDate ? "已就绪" : "待同步") : "未同步"}
                  </PocketBadge>
                ))
              ) : (
                <>
                  <PocketBadge tone="sky">agents</PocketBadge>
                  <PocketBadge tone="sky">claude</PocketBadge>
                  <PocketBadge tone="sky">codex</PocketBadge>
                  <PocketBadge tone="sky">gemini / agy</PocketBadge>
                  <PocketBadge tone="sky">dsh-tui</PocketBadge>
                  <PocketBadge tone="sky">omp</PocketBadge>
                </>
              )}
            </div>
          </div>
          <PocketButton
            size="sm"
            variant="soft"
            disabled={syncing}
            data-testid="exp-hrp-sync-btn"
            onClick={() => void handleSyncNow()}
          >
            {syncing ? <RefreshCw size={13} className="pk-spin" /> : <Check size={13} />}
            <span>{syncing ? "同步中…" : "立即同步"}</span>
          </PocketButton>
        </div>
      </div>

      <SetHeading>特殊模式与模块化 Harness 适配</SetHeading>
      <div className="sf-net-card">
        <div className="sf-net-card-top">
          <div className="sf-net-card-main">
            <div className="sf-net-card-title">
              <SwarmHexIcon size={15} />
              <span>Antigravity 工蜂群（Swarm Hive）专属视图</span>
              <PocketBadge tone={swarmHiveView ? "mint" : "neutral"}>
                {swarmHiveView ? "已启用" : "已关闭"}
              </PocketBadge>
            </div>
            <div className="sf-net-card-meta">
              识别 Antigravity <code className="exp-inline-code">/swarm</code> 拓扑，在对话顶部蜂群栏、顶栏 <code className="exp-inline-code">⬡</code> 与侧栏展示蜂巢状态。
            </div>
            <div className="exp-hive-preview" aria-hidden="true">
              <span className="swarm-hive-node is-queen">
                <SwarmHexIcon size={10.5} />
                <span>蜂王</span>
              </span>
              <span className="swarm-hive-node is-worker status-working">
                <span className="swarm-hive-dot status-working" />
                <span className="swarm-hive-name">dev-1</span>
                <span className="swarm-hive-role tone-mint">工蜂</span>
              </span>
              <span className="swarm-hive-node is-worker status-working">
                <span className="swarm-hive-dot status-working" />
                <span className="swarm-hive-name">qa-verify</span>
                <span className="swarm-hive-role tone-warn">质检</span>
              </span>
              <span className="swarm-hive-node is-worker status-waiting">
                <span className="swarm-hive-dot status-waiting" />
                <span className="swarm-hive-name">monitor</span>
                <span className="swarm-hive-role tone-warn">巡检</span>
              </span>
            </div>
          </div>
          <PocketSwitch
            checked={swarmHiveView}
            onCheckedChange={(v) =>
              void handleToggleExperimentalFlag("experimental.swarmHiveView", v, "Antigravity 工蜂群专属视图")
            }
            label="Antigravity 工蜂群专属视图"
            data-testid="exp-swarm-hive-switch"
          />
        </div>
      </div>

      <div className="sf-net-card" style={{ marginTop: 10 }}>
        <div className="sf-net-card-top">
          <div className="sf-net-card-main">
            <div className="sf-net-card-title">
              <Sparkles size={15} />
              <span>DeepSeek Harness（dsh-tui / dst）专属模块</span>
              <PocketBadge tone={dshTuiAdapter ? "sky" : "neutral"}>
                {dshTuiAdapter ? "已启用" : "已关闭"}
              </PocketBadge>
            </div>
            <div className="sf-net-card-meta">
              识别 <code className="exp-inline-code">dsh</code> / <code className="exp-inline-code">dsh-tui</code> / <code className="exp-inline-code">dst</code> 会话、推理等级与编队形态。
            </div>
          </div>
          <PocketSwitch
            checked={dshTuiAdapter}
            onCheckedChange={(v) =>
              void handleToggleExperimentalFlag("experimental.dshTuiAdapter", v, "DeepSeek Harness 专属模块")
            }
            label="DeepSeek Harness 专属模块"
            data-testid="exp-dsh-tui-switch"
          />
        </div>
      </div>

      <div className="sf-net-card" style={{ marginTop: 10 }}>
        <div className="sf-net-card-top">
          <div className="sf-net-card-main">
            <div className="sf-net-card-title">
              <FlaskConical size={15} />
              <span>DeepSeek 风格悬浮轮次刻度导航</span>
              <PocketBadge tone={chatTurnRail ? "mint" : "neutral"}>
                {chatTurnRail ? "已启用" : "已关闭"}
              </PocketBadge>
            </div>
            <div className="sf-net-card-meta">
              对话右侧独立槽位刻度线，悬停预览单轮问答，点击任意刻度直达对应位置，不遮挡正文。
            </div>
          </div>
          <PocketSwitch
            checked={chatTurnRail}
            onCheckedChange={(v) =>
              void handleToggleExperimentalFlag("experimental.chatTurnRail", v, "悬浮轮次刻度导航")
            }
            label="悬浮轮次刻度导航"
            data-testid="exp-chat-turn-rail-switch"
          />
        </div>
      </div>
    </div>
  );
}
