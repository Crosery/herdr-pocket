import { useCallback, useEffect, useState } from "react";
import { Check, FolderInput, RefreshCw, Sparkles, Waypoints } from "lucide-react";
import { isTauri } from "../../lib/bridge";
import { setConfig, useClientConfig } from "../../lib/config";
import { native, type HrpCliStatus } from "../../lib/native";
import { PocketBadge, PocketButton, PocketSwitch, useToast } from "../../components/PocketUI";
import { SwarmHexIcon } from "../../components/harnesses/SwarmHiveVisuals";
import { SetHeading } from "./rows";

/** Custom window event dispatched to open the read-only local workspace import modal. */
export const OPEN_WORKSPACE_IMPORT_EVENT = "pocket:open-workspace-import";

/**
 * Graduated multi-session harness & workspace onboarding controls surfaced inside MachinesPane.
 * Shares the exact same `experimental.*` client config keys as the legacy compatibility fold.
 */
export function MachinesGraduatedSection() {
  const toast = useToast();
  const cfg = useClientConfig();
  const inTauri = isTauri();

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
  }, [refreshStatus]);

  const handleToggleFlag = useCallback(
    async (
      key: "experimental.swarmHiveView" | "experimental.dshTuiAdapter",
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
          toast("已开启 Atma 自动跨会话协作并同步本机 AI 工具技能目录");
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

  const handleOpenWorkspaceImport = useCallback(() => {
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent(OPEN_WORKSPACE_IMPORT_EVENT));
    }
  }, []);

  const targets = status?.skillTargets ?? [];

  return (
    <div data-testid="machines-graduated-section">
      <SetHeading>跨会话协作、编队与工作区导入</SetHeading>

      <div className="sf-net-card" data-testid="machines-card-hrp-collab">
        <div className="sf-net-card-top">
          <div className="sf-net-card-main">
            <div className="sf-net-card-title">
              <Waypoints size={14} />
              <span>Atma 自动跨会话协作</span>
              <PocketBadge tone={hrpAutoCollab ? "mint" : "neutral"}>
                {hrpAutoCollab ? "已开启" : "已关闭"}
              </PocketBadge>
            </div>
            <div className="sf-net-card-meta">
              自动同步协作技能到本机 AI 工具。
              {targets.length > 0
                ? ` 已检测 ${targets.filter((t) => t.installed).length}/${targets.length} 个工具。`
                : ""}
            </div>
          </div>
          <div className="row" style={{ gap: 8, alignItems: "center", flexShrink: 0 }}>
            <PocketButton
              size="sm"
              variant="soft"
              disabled={syncing}
              data-testid="machines-hrp-sync-btn"
              onClick={() => void handleSyncNow()}
            >
              {syncing ? <RefreshCw size={12} className="pk-spin" /> : <Check size={12} />}
              <span>{syncing ? "同步中…" : "同步"}</span>
            </PocketButton>
            <PocketSwitch
              checked={hrpAutoCollab}
              onCheckedChange={(v) => void handleToggleHrpAutoCollab(v)}
              label="Atma 自动跨会话协作"
              data-testid="machines-hrp-auto-collab-switch"
            />
          </div>
        </div>
      </div>

      <div className="sf-net-card" style={{ marginTop: 8 }} data-testid="machines-card-swarm-hive">
        <div className="sf-net-card-top">
          <div className="sf-net-card-main">
            <div className="sf-net-card-title">
              <SwarmHexIcon size={14} />
              <span>Antigravity 工蜂群</span>
              <PocketBadge tone={swarmHiveView ? "mint" : "neutral"}>
                {swarmHiveView ? "已开启" : "已关闭"}
              </PocketBadge>
            </div>
            <div className="sf-net-card-meta">原生工蜂树与交互网状拓扑图。</div>
          </div>
          <PocketSwitch
            checked={swarmHiveView}
            onCheckedChange={(v) => void handleToggleFlag("experimental.swarmHiveView", v, "Antigravity 工蜂群")}
            label="Antigravity 工蜂群"
            data-testid="machines-swarm-hive-switch"
          />
        </div>
      </div>

      <div className="sf-net-card" style={{ marginTop: 8 }} data-testid="machines-card-dsh-tui">
        <div className="sf-net-card-top">
          <div className="sf-net-card-main">
            <div className="sf-net-card-title">
              <Sparkles size={14} />
              <span>DeepSeek Harness（dsh-tui）适配</span>
              <PocketBadge tone={dshTuiAdapter ? "sky" : "neutral"}>
                {dshTuiAdapter ? "已开启" : "已关闭"}
              </PocketBadge>
            </div>
            <div className="sf-net-card-meta">识别 dsh / dsh-tui / dst 会话与编队。</div>
          </div>
          <PocketSwitch
            checked={dshTuiAdapter}
            onCheckedChange={(v) => void handleToggleFlag("experimental.dshTuiAdapter", v, "DeepSeek Harness 适配")}
            label="DeepSeek Harness（dsh-tui）适配"
            data-testid="machines-dsh-tui-switch"
          />
        </div>
      </div>

      <div className="sf-net-card" style={{ marginTop: 8 }} data-testid="machines-card-workspace-import">
        <div className="sf-net-card-top">
          <div className="sf-net-card-main">
            <div className="sf-net-card-title">
              <FolderInput size={14} />
              <span>本机工作区快速导入</span>
            </div>
            <div className="sf-net-card-meta">
              纯只读扫描并预览本机已有工作区目录或档案，零修改原文件、零自动启动终端，支持一键撤销。
            </div>
          </div>
          <PocketButton
            size="sm"
            variant="soft"
            data-testid="machines-import-workspace-btn"
            onClick={handleOpenWorkspaceImport}
          >
            <FolderInput size={13} />
            <span>从本机已有工作区导入</span>
          </PocketButton>
        </div>
      </div>
    </div>
  );
}
